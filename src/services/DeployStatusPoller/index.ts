import { DEPLOY_STATUS_POLLING_TIMEOUT } from "@config/index";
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
    isDeployVerdictStatus,
    isErrorWithMessage,
    runProtected,
    setLongTimeout,
    TCancelTimer,
} from "@utils/index";
import type { INetworkContextInput, NetworkId } from "@domains/Network";
import { DeployStatusSource, createPolling, getPollingIntervals } from "@services/DeployPollingScheduler";

export type { DeployStatusSource } from "@services/DeployPollingScheduler";

export interface IDeployConfirmedResult {
    deployId: string;
    blockHash?: string;
}

export interface IDeployMonitorSnapshot {
    readonly deployId: string;
    readonly networkId: NetworkId;
    readonly result: Readonly<IDeployStatusResult>;
    readonly source: DeployStatusSource | null;
    readonly blockHash?: string;
}

export interface IDeployWatchCallbacks {
    /** Current Rust monitor snapshot, then updates when its contents change. */
    onSnapshot?: (snapshot: IDeployMonitorSnapshot) => void;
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

export interface IClientDeployWatchOptions extends IDeployWatchOptions {
    /** Monitor a specific network even if it is no longer selected. */
    networkId?: NetworkId;
}

export class DeployWatchCancelledError extends Error {
    constructor() {
        super("Deploy observation was cancelled");
        this.name = "DeployWatchCancelledError";
    }
}

export interface IDeployWatchHandle {
    cancel: () => void;
    done: Promise<IDeployConfirmedResult>;
}

const DEFAULT_INTERVAL_IN_MILLISECOND: number = 5000;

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

    constructor(
        context: INetworkContextInput,
        private readonly sharedWatch?: DeployStatusPoller["watch"],
    ) {
        super(context);
    }

    public watch(
        deployId: string,
        callbacks: IDeployWatchCallbacks = {},
        options: IDeployWatchOptions = {},
    ): IDeployWatchHandle {
        if (this.sharedWatch) return this.sharedWatch(deployId, callbacks, options);

        validateInitialIntervalMs(options.initialIntervalMs);
        const { startedAtMs, initialIntervalMs, intervalMs, timeoutMs = DEPLOY_STATUS_POLLING_TIMEOUT } = options;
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
            const polling = createPolling(
                api,
                deployId,
                active,
                report,
                onRequestError,
                { initialIntervalMs, startedAtMs: startedAtMs ?? started, deadline },
            );
            cancelPoll = polling.cancel;
            polling.start();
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

    public waitFor(
        deployId: string,
        options?: IDeployWatchOptions,
    ): Promise<IDeployConfirmedResult> {
        return this.watch(deployId, {}, options).done;
    }
}
