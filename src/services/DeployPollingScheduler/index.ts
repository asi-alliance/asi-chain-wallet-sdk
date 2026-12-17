import { ReadRateLimitError, RESUME_JITTER_MS, resumeJitterMs } from "@services/ReadRateLimiter";
import { DeployStatus, IDeployStatusResult } from "@domains/Deploy";
import NodeApiAdapter from "@domains/NodeApiAdapter";
import {
    isDeployTerminalStatus,
    setLongTimeout,
    TCancelTimer,
} from "@utils/index";

const FINAL_CHECK_LEAD_MS = 5_000;
const FALLBACK_COALESCE_MS = 1_000;

const retryTime = (error: ReadRateLimitError, nextTick: number): number =>
    error.fromResponse
        ? Math.max(nextTick, error.retryAtMs) + (error.resumeAtMs - error.retryAtMs)
        : error.resumeAtMs;

export const getPollingIntervals = (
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

export type DeployStatusSource = "observer" | "validator";
type ObservedStatus = IDeployStatusResult & { blockHash?: string };

interface PollingOptions {
    initialIntervalMs?: number;
    intervalMs?: number;
    useDefaultIntervals?: boolean;
    hasPeers?: () => boolean;
    startedAtMs: number;
    deadline: number;
    finalCheckDeadline?: number;
}

export const createPolling = (
    api: NodeApiAdapter,
    deployId: string,
    active: () => boolean,
    report: (status: ObservedStatus, source: DeployStatusSource) => void,
    fail: (error: unknown) => void,
    initial: PollingOptions,
): {
    start: () => void;
    cancel: TCancelTimer;
    update: (options: PollingOptions, joiningDeadline?: number) => void;
} => {
    const validatorRequest = new AbortController();
    const observerRequest = new AbortController();
    const validatorOptions = { background: true, schedule: {}, propagateRateLimit: true };
    const observerOptions = { ...validatorOptions, schedule: {}, requireBlockHash: true };

    const normalizeStart = (time: number): number =>
        Number.isFinite(time) ? Math.min(time, Date.now()) : Date.now();
    let { initialIntervalMs, intervalMs, deadline, useDefaultIntervals } = initial;
    let started = normalizeStart(initial.startedAtMs);
    const validator = api.getValidatorDeployStatus?.bind(api);
    const firstTick = Date.now();
    const delay = (tick: number, source: 0 | 1): number => {
        const [primary, observer] = getPollingIntervals(tick - started);
        const base = tick === firstTick ? initialIntervalMs ?? primary : primary;
        const regular = source === 1 && validator ? Math.max(base, observer) : base;
        if (intervalMs === undefined) {
            return regular;
        }

        return useDefaultIntervals ? Math.min(intervalMs, regular) : intervalMs;
    };
    let nextValidator = validator ? 0 : Infinity;
    let nextObserver = 0;
    let lastValidatorTick = -Infinity;
    let lastObserverTick = -Infinity;
    let lastFallbackTick = -Infinity;
    let lastRoundAt = -Infinity;
    let validatorFinalRetryUsed = false;
    let validatorRetryAt: number | undefined;
    let observerRetryAt: number | undefined;
    let validatorLimit: ReadRateLimitError | undefined;
    let observerLimit: ReadRateLimitError | undefined;
    let observerResumeAt = 0;
    let checkingHint = false;
    let wakeAt = 0;
    let finalRetryUsed = false;
    let finalCheckDeadline = initial.finalCheckDeadline ?? deadline;
    let finalCheckAt = finalCheckDeadline - FINAL_CHECK_LEAD_MS;
    const inFinalWindow = (): boolean => finalCheckDeadline < Infinity && finalCheckAt === Infinity;
    let lastReadAt = -Infinity;
    let observing = false;
    let probing = false;
    let observedDuringProbe = false;
    let unavailable = false;
    let deferredStatus: ObservedStatus | undefined;
    let followUp = false;
    let followUpProbe = false;
    let lastHint: "Failed" | "Finalized" | undefined;
    let knownBlockHash: string | undefined;

    const reportDeferred = (): void => {
        const status = deferredStatus;
        deferredStatus = undefined;
        if (status) {
            report(status, "observer");
        }
    };

    const observe = async (): Promise<void> => {
        if (observing || !active() || (observerRetryAt ?? 0) > Date.now()) {
            return;
        }

        observerRetryAt = undefined;
        observerLimit = undefined;
        observing = true;
        observedDuringProbe = true;
        lastReadAt = Date.now();
        try {
            const status: ObservedStatus = await api.getObserverDeployStatus(
                deployId,
                observerRequest.signal,
                observerOptions,
            );
            if (!active()) {
                return;
            }

            knownBlockHash = status.blockHash ?? knownBlockHash;
            // A paired queue verdict can supersede an intermediate status.
            // Terminal observer evidence always wins immediately.
            if (
                probing &&
                !unavailable &&
                !isDeployTerminalStatus(status.status)
            ) {
                deferredStatus = status;
            } else {
                // Only a completed fallback read supersedes a held status.
                deferredStatus = undefined;
                report(status, "observer");
            }
        } catch (error) {
            if (!active()) {
                return;
            }

            if (!(error instanceof ReadRateLimitError)) {
                throw error;
            }

            observerLimit = checkingHint ? undefined : error;
            observerResumeAt = error.resumeAtMs;
            observerRetryAt = checkingHint ? observerResumeAt : retryTime(error, nextObserver);
            if (error.fromResponse && !finalRetryUsed &&
                Date.now() >= finalCheckDeadline - FINAL_CHECK_LEAD_MS &&
                observerResumeAt < finalCheckDeadline) {
                finalRetryUsed = true;
                observerLimit = undefined;
                observerRetryAt = observerResumeAt;
            }

            if (!probing || unavailable) {
                reportDeferred();
            }

            schedule();
        } finally {
            observing = false;
            checkingHint = false;
        }

        if (followUp && active()) {
            followUp = false;
            await observe();
        }
    };

    // Only an actual fallback read replaces a future regular tick. A due
    // tick still advances when the previous request is taking too long.
    const readObserver = (now: number, due = false): void => {
        if (now < (observerRetryAt ?? 0)) {
            return;
        }

        if (
            !due && !inFinalWindow() && observerRetryAt === undefined &&
            now < nextObserver &&
            (observing || now - lastReadAt < Math.min(initialIntervalMs ?? Infinity, FALLBACK_COALESCE_MS))
        ) {
            return;
        }

        const finalWindow = inFinalWindow();
        if (now >= nextObserver || (!finalWindow &&
            !(nextObserver > finalCheckAt && nextObserver < finalCheckDeadline))) {
            lastObserverTick = now;
            nextObserver = now + delay(now, 1);
        }

        if (observing && finalWindow) {
            followUp = true;
        }

        void observe().catch(fail);
    };

    const probe = async (): Promise<void> => {
        probing = true;
        unavailable = false;
        observedDuringProbe = observing;
        try {
            const result = await validator?.(
                deployId,
                validatorRequest.signal,
                validatorOptions,
            );
            if (!active()) {
                return;
            }

            if (result?.verdict) {
                deferredStatus = undefined;
                report({ ...result.verdict, blockHash: knownBlockHash }, "validator");
                return;
            }

            unavailable = !result;
            if (!result) {
                // An unavailable or incompatible validator leaves the
                // observer responsible for every poll.
                if (!observedDuringProbe) {
                    readObserver(Date.now());
                }
            } else if ((intervalMs !== undefined && !useDefaultIntervals) || result.state === "Pending") {
                lastHint = undefined;
            } else if (result.state !== lastHint) {
                lastHint = result.state;
                checkingHint = true;
                if (observerRetryAt !== undefined) {
                    observerLimit = undefined;
                    observerRetryAt = observerResumeAt;
                    schedule();
                }
                // Use the fresh observation for this round, even if the
                // first read completed before the hint arrived.
                if (deferredStatus?.status === DeployStatus.INCLUDED_IN_BLOCK || (observerRetryAt ?? 0) > Date.now()) {
                    reportDeferred();
                }

                if (observing) {
                    followUp = true;
                } else {
                    void observe().catch(fail);
                }

                return;
            }

            reportDeferred();
        } catch (error) {
            if (!active()) {
                return;
            }

            if (!(error instanceof ReadRateLimitError)) {
                throw error;
            }

            validatorLimit = error;
            validatorRetryAt = retryTime(error, nextValidator);
            if (inFinalWindow() && !validatorFinalRetryUsed &&
                error.resumeAtMs < finalCheckDeadline) {
                validatorFinalRetryUsed = true;
                validatorRetryAt = error.resumeAtMs;
            }

            unavailable = error.fromResponse || error.retryAtMs > Date.now();
            schedule();
            reportDeferred();
        } finally {
            probing = false;
            if (followUpProbe && active()) {
                followUpProbe = false;
                void probe().catch(fail);
            }
        }
    };

    let cancel: TCancelTimer | undefined;

    const observerDueAt = (): number => {
        if (observerRetryAt !== undefined) {
            return observerRetryAt;
        }

        if (!validatorLimit || !unavailable) {
            return nextObserver;
        }
        // A paused validator cannot drive fallback ticks. Keep the observer
        // on the faster cadence until the next probe, respecting its own pause.
        const tick = Math.max(lastFallbackTick, lastObserverTick);
        const fallbackAt = tick + delay(tick, 0);
        return Math.min(nextObserver, Math.max(lastReadAt + FALLBACK_COALESCE_MS, fallbackAt));
    };

    const nextReadAt = (): number => Math.min(
        validatorRetryAt ?? nextValidator,
        observerDueAt(),
        finalCheckAt,
    );

    const staggerWake = (now: number): number => {
        const until = finalCheckDeadline > now ? finalCheckDeadline : deadline;
        const window = Math.min(RESUME_JITTER_MS, Math.floor((until - now) / 2));
        return now + Math.ceil(resumeJitterMs() * window / RESUME_JITTER_MS);
    };

    const schedule = (): void => {
        cancel?.();
        if (!active()) {
            return;
        }

        const next = Math.max(wakeAt, nextReadAt());
        if (next < deadline) {
            cancel = setLongTimeout(tick, Math.max(1, next - Date.now()));
        }
    };

    const tick = (): void => {
        if (!active()) {
            return;
        }

        // Stagger the whole overdue round once, including final checks.
        // Reserve at least half the remaining time for the response.
        const now = Date.now();
        if (!wakeAt && lastValidatorTick !== -Infinity &&
            now - nextReadAt() >= RESUME_JITTER_MS &&
            (initial.hasPeers?.() || validatorLimit || observerLimit)) {
            wakeAt = staggerWake(now);
            if (wakeAt > now) {
                schedule();
                return;
            }
        }

        wakeAt = 0;
        const observerDue = now >= observerDueAt();

        const finalDue = now >= finalCheckAt;
        if (finalDue) {
            finalCheckAt = Infinity;
            if (validatorLimit && validatorLimit.resumeAtMs < finalCheckDeadline) {
                validatorFinalRetryUsed = true;
                validatorRetryAt = validatorLimit.resumeAtMs;
            }

            if (observerRetryAt !== undefined && !finalRetryUsed &&
                observerResumeAt < finalCheckDeadline) {
                observerLimit = undefined;
                observerRetryAt = observerResumeAt;
            }
        }

        const validatorDue = now >= (validatorRetryAt ?? nextValidator);
        const fallback = validatorDue && (probing || unavailable);
        // Advance even when an in-flight observer prevents a new request.
        if (observerDue) {
            lastFallbackTick = now;
        }

        if (finalDue || (validatorDue && observerDue)) {
            lastRoundAt = now;
        }

        if (validatorDue) {
            validatorRetryAt = undefined;
            validatorLimit = undefined;
            lastValidatorTick = now;
            nextValidator = now + delay(now, 0);
        }
        // A final check must neither displace regular reads nor bypass a 429 pause.
        if (validator && (validatorDue || (finalDue && validatorRetryAt === undefined))) {
            if (probing) {
                unavailable = true;
                followUpProbe = inFinalWindow();
            } else {
                void probe().catch(fail);
            }
        }

        if (observerDue || fallback || finalDue) {
            readObserver(now, observerDue || finalDue);
        }

        schedule();
    };

    return {
        start: tick,
        cancel: () => {
            cancel?.();
            validatorRequest.abort();
            observerRequest.abort();
        },
        update: (options, joiningDeadline) => {
            const start = normalizeStart(options.startedAtMs);
            if (initialIntervalMs !== options.initialIntervalMs || intervalMs !== options.intervalMs || started !== start ||
                useDefaultIntervals !== options.useDefaultIntervals) {
                initialIntervalMs = options.initialIntervalMs;
                useDefaultIntervals = options.useDefaultIntervals;
                started = start;
                intervalMs = options.intervalMs;
                if (validator) {
                    nextValidator = lastValidatorTick + delay(lastValidatorTick, 0);
                }

                nextObserver = lastObserverTick + delay(lastObserverTick, 1);
                if (validatorLimit && !validatorFinalRetryUsed) {
                    validatorRetryAt = retryTime(validatorLimit, nextValidator);
                }

                if (observerLimit) {
                    observerRetryAt = retryTime(observerLimit, nextObserver);
                }
            }

            deadline = options.deadline;
            const nextCheck = options.finalCheckDeadline ?? deadline;
            if (finalCheckDeadline !== nextCheck) {
                finalCheckDeadline = nextCheck;
                const now = Date.now();
                if (wakeAt > now && wakeAt > now + (nextCheck - now) / 2) {
                    wakeAt = Math.min(wakeAt, staggerWake(now));
                }

                finalRetryUsed = false;
                if (validatorFinalRetryUsed && validatorLimit) {
                    validatorRetryAt = retryTime(validatorLimit, nextValidator);
                }

                validatorFinalRetryUsed = false;
                // A newly attached short watch can reuse a recent paired read.
                finalCheckAt = Math.max(nextCheck - FINAL_CHECK_LEAD_MS, lastRoundAt + FALLBACK_COALESCE_MS);
            }

            // Give a short fixed watch one shared read without moving regular ticks.
            const now = Date.now();
            if (
                joiningDeadline !== undefined && now < joiningDeadline &&
                joiningDeadline <= nextReadAt() && now >= wakeAt &&
                now - lastRoundAt >= FALLBACK_COALESCE_MS
            ) {
                lastRoundAt = now;
                if (validator && !probing && validatorRetryAt === undefined) {
                    void probe().catch(fail);
                }
                void observe().catch(fail);
            }

            schedule();
        },
    };
};
