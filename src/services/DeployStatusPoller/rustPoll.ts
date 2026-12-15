import { IDeployStatusResult } from "@domains/Deploy";
import RustNodeApiAdapter, {
    DeployFinalizationState,
} from "@domains/NodeApiAdapter/Rust";
import {
    isDeployTerminalStatus,
    setLongTimeout,
    TCancelTimer,
} from "@utils/index";

const FINAL_CHECK_LEAD_MS = 5_000;
const FALLBACK_COALESCE_MS = 1_000;

const intervals = (
    ageMs: number,
): [validatorMs: number, observerMs: number] => {
    if (ageMs < 30_000) return [5_000, 15_000];
    if (ageMs < 60_000) return [10_000, 30_000];
    if (ageMs < 180_000) return [15_000, 30_000];
    return [30_000, 60_000];
};

// Neither request owns the other one's lifetime. A stalled source must not
// suppress later reads or a terminal answer from the other source.
export const startRustPolling = (
    api: RustNodeApiAdapter,
    deployId: string,
    active: () => boolean,
    report: (status: IDeployStatusResult) => void,
    fail: (error: unknown) => void,
    {
        intervalMs,
        startedAtMs,
        deadline,
    }: {
        intervalMs?: number;
        startedAtMs: number;
        deadline: number;
    },
): TCancelTimer => {
    const started = Number.isFinite(startedAtMs)
        ? Math.min(startedAtMs, Date.now())
        : Date.now();
    let nextValidator = 0;
    let nextObserver = 0;
    let finalCheckAt = deadline - FINAL_CHECK_LEAD_MS;
    let lastReadAt = -Infinity;
    let observing = false;
    let probing = false;
    let observedDuringProbe = false;
    let unavailable = false;
    let deferredStatus: IDeployStatusResult | undefined;
    let lastHint: DeployFinalizationState | undefined;

    const observe = async (): Promise<void> => {
        if (observing || !active()) return;
        observing = true;
        observedDuringProbe = true;
        lastReadAt = Date.now();
        try {
            const status = await api.getObserverDeployStatus(deployId);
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
                report(status);
            }
        } finally {
            observing = false;
        }
    };

    // Only an actual fallback read replaces a future regular tick. A due
    // tick still advances when the previous request is taking too long.
    const readObserver = (now: number): void => {
        if (
            now < nextObserver &&
            (observing || now - lastReadAt < FALLBACK_COALESCE_MS)
        ) {
            return;
        }
        const [, observerMs] = intervals(now - started);
        nextObserver = now + (intervalMs ?? observerMs);
        void observe().catch(fail);
    };

    const probe = async (): Promise<void> => {
        probing = true;
        unavailable = false;
        observedDuringProbe = observing;
        try {
            const result = await api.probeValidator(deployId);
            if (!active()) return;

            const observed = deferredStatus;
            deferredStatus = undefined;
            if (result?.verdict) {
                report(result.verdict);
                return;
            }

            unavailable = !result;
            if (!result) {
                // An unavailable or incompatible validator leaves the
                // observer responsible for every poll.
                if (!observedDuringProbe) readObserver(Date.now());
            } else if (result.state === DeployFinalizationState.PENDING) {
                lastHint = undefined;
            } else if (result.state !== lastHint) {
                lastHint = result.state;
                // Use the fresh observation for this round, even if the
                // first read completed before the hint arrived.
                void observe().catch(fail);
                return;
            }
            if (observed) report(observed);
        } finally {
            probing = false;
        }
    };

    let cancel: TCancelTimer | undefined;

    const tick = (): void => {
        if (!active()) return;

        // Schedule from the actual wake-up time. A suspended tab owes no
        // requests for the ticks it missed.
        const now = Date.now();
        const [validatorMs] = intervals(now - started);
        const validatorDue = now >= nextValidator;
        const fallback = validatorDue && (probing || unavailable);

        if (validatorDue) {
            nextValidator = now + (intervalMs ?? validatorMs);
            if (probing) {
                // Let fresh results through while the validator is slow.
                unavailable = true;
            } else {
                void probe().catch(fail);
            }
        }
        if (now >= nextObserver || fallback) readObserver(now);

        // The observer may see execution while the validator still reports
        // Pending. Leave time for a final response regardless of its verdict.
        if (now >= finalCheckAt) {
            finalCheckAt = Infinity;
            // Preserve a caller's scheduled read in the final five seconds.
            const hasCustomRead =
                intervalMs !== undefined && nextObserver < deadline;
            if (
                !hasCustomRead &&
                !observing &&
                now - lastReadAt >= FINAL_CHECK_LEAD_MS
            ) {
                readObserver(now);
            }
        }

        const next = Math.min(nextValidator, nextObserver, finalCheckAt);
        cancel = setLongTimeout(tick, Math.max(1, next - now));
    };

    tick();
    return () => cancel?.();
};
