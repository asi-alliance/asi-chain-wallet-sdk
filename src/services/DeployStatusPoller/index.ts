import ApiWorker from "@domains/ApiWorker";
import { DeployStatus, IDeployStatusResult } from "@domains/Deploy";
import {
    ApiRequestError,
    ApiSource,
    DeployTimeoutError,
    DeployVerdictError,
    UnknownErrorReason,
} from "@domains/CustomError";
import {
    getErrorMessage,
    isDeployTerminalStatus,
    isDeployVerdictStatus,
    isErrorWithMessage,
    runProtected,
    setLongTimeout,
    TCancelTimer,
} from "@utils/index";

export interface IDeployConfirmedResult {
    deployId: string;
    blockHash?: string;
}

export interface IDeployWatchCallbacks {
    onConfirmed?: (result: IDeployConfirmedResult) => void;
    onError?: (error: Error) => void;
    onStatus?: (status: IDeployStatusResult, deployId: string) => void;
    onVerdict?: (error: DeployVerdictError) => void;
}

export interface IDeployWatchOptions {
    /** Operation creation time in milliseconds, used for adaptive polling. */
    startedAtMs?: number;
    /** Positive finite delay before the second tick. Enables adaptive polling and overrides intervalMs. */
    initialIntervalMs?: number;
    /** @deprecated Use initialIntervalMs for adaptive polling. Defaults to a fixed 5 s. */
    intervalMs?: number;
    timeoutMs?: number;
}

export interface IDeployWatchHandle {
    cancel: () => void;
    done: Promise<IDeployConfirmedResult>;
}

const DEFAULT_INTERVAL_IN_MILLISECOND: number = 5000;
const DEFAULT_TIMEOUT_IN_MILLISECONDS: number = 180000;

const FINAL_CHECK_LEAD_MS = 5_000;
const FALLBACK_COALESCE_MS = 1_000;

const getPollingIntervals = (
    ageMs: number,
): [validatorMs: number, observerMs: number] => {
    if (ageMs < 30_000) {
        return [5_000, 15_000];
    }
    if (ageMs < 60_000) {
        return [10_000, 30_000];
    }
    if (ageMs < 180_000) {
        return [15_000, 30_000];
    }
    return [30_000, 60_000];
};

export const validateInitialIntervalMs = (initialIntervalMs?: number): void => {
    if (
        initialIntervalMs !== undefined &&
        (!Number.isFinite(initialIntervalMs) || initialIntervalMs <= 0)
    ) {
        throw new RangeError("initialIntervalMs must be positive and finite");
    }
};

export default class DeployStatusPoller extends ApiWorker {
    public static getInitialIntervalMs(startedAtMs: number): number {
        return getPollingIntervals(Date.now() - startedAtMs)[0];
    }

    public watch(
        deployId: string,
        callbacks: IDeployWatchCallbacks = {},
        {
            startedAtMs,
            initialIntervalMs,
            intervalMs,
            timeoutMs = DEFAULT_TIMEOUT_IN_MILLISECONDS,
        }: IDeployWatchOptions = {},
    ): IDeployWatchHandle {
        validateInitialIntervalMs(initialIntervalMs);

        let checking: boolean = false;
        let finished: boolean = false;
        let cancelPoll: TCancelTimer;
        let cancelTimeout: TCancelTimer;
        let resolveDone!: (result: IDeployConfirmedResult) => void;
        let rejectDone!: (error: Error) => void;

        const done = new Promise<IDeployConfirmedResult>((resolve, reject) => {
            resolveDone = resolve;
            rejectDone = reject;
        });

        const notify = (callback: () => void): void =>
            runProtected(callback, (error: unknown) =>
                console.error(
                    `DeployStatusPoller: watch callback failed for the deploy ${deployId}:`,
                    error,
                ),
            );

        const stop = (): void => {
            if (finished) {
                return;
            }

            finished = true;
            cancelPoll();
            cancelTimeout();
        };

        const succeed = (result: IDeployConfirmedResult): void => {
            if (finished) {
                return;
            }

            stop();

            notify(() => callbacks.onConfirmed?.(result));

            resolveDone(result);
        };

        const fail = (error: Error, notifyCause?: () => void): void => {
            if (finished) {
                return;
            }

            stop();

            notify(() => notifyCause?.());
            notify(() => callbacks.onError?.(error));

            rejectDone(error);
        };

        const api = this.getApi();
        const started = Date.now();
        const deadline = started + timeoutMs;
        const active = (): boolean => !finished && Date.now() < deadline;

        const report = (status: IDeployStatusResult): void => {
            if (!active()) {
                return;
            }

            notify(() => callbacks.onStatus?.(status, deployId));

            if (status.status === DeployStatus.FINALIZED) {
                succeed({ deployId });
            } else if (isDeployVerdictStatus(status.status)) {
                const verdict = new DeployVerdictError(
                    deployId,
                    status.status,
                    "detail" in status ? status.detail : undefined,
                );

                fail(verdict, () => callbacks.onVerdict?.(verdict));
            }
        };

        const onRequestError = (error: unknown): void => {
            fail(
                isErrorWithMessage(error)
                    ? error
                    : new ApiRequestError(
                          ApiSource.NODE,
                          `DeployStatusPoller.watch of the deploy ${deployId}`,
                          getErrorMessage(error, UnknownErrorReason.NODE_API),
                      ),
            );
        };

        const tick = async (): Promise<void> => {
            if (checking || !active()) {
                return;
            }

            checking = true;

            try {
                report(await api.getDeployStatus(deployId));
            } catch (error) {
                onRequestError(error);
            } finally {
                checking = false;
            }
        };

        cancelTimeout = setLongTimeout(
            () => fail(new DeployTimeoutError(deployId, timeoutMs)),
            timeoutMs,
        );

        if (initialIntervalMs !== undefined) {
            cancelPoll = this.startAdaptivePolling(
                deployId,
                active,
                report,
                onRequestError,
                initialIntervalMs,
                startedAtMs ?? started,
                deadline,
            );
        } else {
            const timer = setInterval(
                tick,
                intervalMs ?? DEFAULT_INTERVAL_IN_MILLISECOND,
            );
            cancelPoll = () => clearInterval(timer);
            void tick();
        }

        void done.catch(() => undefined);

        return { cancel: stop, done };
    }

    private startAdaptivePolling(
        deployId: string,
        active: () => boolean,
        report: (status: IDeployStatusResult) => void,
        fail: (error: unknown) => void,
        initialIntervalMs: number,
        startedAtMs: number,
        deadline: number,
    ): TCancelTimer {
        const api = this.getApi();
        const validator = api.getValidatorDeployStatus?.bind(api);
        const coalesceMs = Math.min(initialIntervalMs, FALLBACK_COALESCE_MS);
        const started = Number.isFinite(startedAtMs)
            ? Math.min(startedAtMs, Date.now())
            : Date.now();
        let nextValidator = validator ? 0 : Infinity;
        let nextObserver = 0;
        let finalCheckAt = deadline - FINAL_CHECK_LEAD_MS;
        let lastObserverReadAt = -Infinity;
        let followUp = false;
        let observing = false;
        let probing = false;
        let followUpProbe = false;
        let observedDuringProbe = false;
        let validatorUnavailable = false;
        let deferredStatus: IDeployStatusResult | undefined;
        let lastHint: "Failed" | "Finalized" | undefined;

        const observe = async (): Promise<void> => {
            if (observing || !active()) {
                return;
            }

            observing = true;
            observedDuringProbe = true;
            lastObserverReadAt = Date.now();

            try {
                const status: IDeployStatusResult =
                    await api.getObserverDeployStatus(deployId);

                // A paired queue verdict can supersede an intermediate status.
                // Terminal observer evidence always wins immediately.
                if (
                    probing &&
                    !validatorUnavailable &&
                    !isDeployTerminalStatus(status.status)
                ) {
                    deferredStatus = status;
                } else {
                    // Only a completed fallback read supersedes a held status.
                    deferredStatus = undefined;
                    report(status);
                }
            } finally {
                observing = false;
            }

            if (followUp && active()) {
                followUp = false;
                await observe();
            }
        };

        const readObserver = (now: number): void => {
            const finalWindow = finalCheckAt === Infinity;
            const regularDue = now >= nextObserver;
            if (
                !regularDue &&
                !finalWindow &&
                (observing || now - lastObserverReadAt < coalesceMs)
            ) {
                return;
            }

            // A fallback must not displace a regular read after the final check.
            const scheduledAfterFinalCheck =
                nextObserver > finalCheckAt && nextObserver < deadline;
            if (regularDue || (!finalWindow && !scheduledAfterFinalCheck)) {
                const [primaryMs, observerMs] = getPollingIntervals(now - started);
                const delay = nextObserver === 0 ? initialIntervalMs : primaryMs;
                nextObserver = now + (validator ? Math.max(delay, observerMs) : delay);
            }

            if (observing && finalWindow) {
                followUp = true;

                return;
            }

            void observe().catch(fail);
        };

        const probe = async (): Promise<void> => {
            probing = true;
            validatorUnavailable = false;
            observedDuringProbe = observing;

            try {
                const result = await validator?.(deployId);
                if (!active()) {
                    return;
                }

                const observed = deferredStatus;
                deferredStatus = undefined;
                if (result?.verdict) {
                    report(result.verdict);

                    return;
                }

                validatorUnavailable = !result;
                if (!result) {
                    // An unavailable or incompatible validator leaves the
                    // observer responsible for every poll.
                    if (!observedDuringProbe) {
                        readObserver(Date.now());
                    }
                } else if (result.state === "Pending") {
                    lastHint = undefined;
                } else if (result.state !== lastHint) {
                    // A hint cannot supersede evidence of block inclusion.
                    // The refresh may stall or return an older snapshot.
                    if (observed?.status === DeployStatus.INCLUDED_IN_BLOCK) {
                        report(observed);
                    }

                    lastHint = result.state;
                    if (observing) {
                        followUp = true;
                    } else {
                        void observe().catch(fail);
                    }

                    return;
                }

                if (observed) {
                    report(observed);
                }
            } finally {
                probing = false;
                if (followUpProbe && active()) {
                    followUpProbe = false;
                    void probe().catch(fail);
                }
            }
        };

        let cancel: TCancelTimer | undefined;

        const tick = (): void => {
            if (!active()) {
                return;
            }

            // Schedule from the actual wake-up time. A suspended tab owes no
            // requests for the ticks it missed.
            const now: number = Date.now();
            const [validatorMs] = getPollingIntervals(now - started);
            const validatorDue = now >= nextValidator;
            const fallback = validatorDue && (probing || validatorUnavailable);

            const finalCheckDue = now >= finalCheckAt;
            if (finalCheckDue) {
                finalCheckAt = Infinity;
            }

            if (validatorDue) {
                const delay = nextValidator === 0 ? initialIntervalMs : validatorMs;
                nextValidator = now + delay;
            }

            // A regular and a final check on the same tick share one request.
            if (validator && (validatorDue || finalCheckDue)) {
                if (probing) {
                    validatorUnavailable = true;
                    followUpProbe = finalCheckAt === Infinity;
                } else {
                    void probe().catch(fail);
                }
            }

            if (now >= nextObserver || fallback || finalCheckDue) {
                readObserver(now);
            }

            const next = Math.min(nextValidator, nextObserver, finalCheckAt);
            cancel = setLongTimeout(tick, Math.max(1, next - now));
        };

        tick();
        return () => cancel?.();
    }

    public waitFor(
        deployId: string,
        options?: IDeployWatchOptions,
    ): Promise<IDeployConfirmedResult> {
        return this.watch(deployId, {}, options).done;
    }
}
