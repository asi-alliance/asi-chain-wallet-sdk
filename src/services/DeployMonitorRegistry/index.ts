import { DEPLOY_STATUS_POLLING_TIMEOUT } from "@config/index";
import { DeployTimeoutError, DeployVerdictError } from "@domains/CustomError";
import { DeployStatus, IDeployStatusResult } from "@domains/Deploy";
import { INetworkContextInput, NetworkId } from "@domains/Network";
import { getConnectionRevision } from "@domains/NetworkConfigProvider";
import type NodeApiAdapter from "@domains/NodeApiAdapter";
import type {
    IDeployConfirmedResult,
    IDeployMonitorSnapshot,
    IDeployWatchCallbacks,
    IDeployWatchHandle,
    IDeployWatchOptions,
} from "@services/DeployStatusPoller";
import {
    DeployStatusSource,
    createPolling,
} from "@services/DeployPollingScheduler";
import {
    isDeployVerdictStatus,
    runProtected,
    setLongTimeout,
    TCancelTimer,
} from "@utils/index";

type Outcome = IDeployConfirmedResult | Error;
type Polling = ReturnType<typeof createPolling>;

export class DeployWatchCancelledError extends Error {
    constructor() {
        super("Deploy observation was cancelled");
        this.name = "DeployWatchCancelledError";
    }
}

export const validateInitialIntervalMs = (initialIntervalMs?: number): void => {
    if (
        initialIntervalMs !== undefined &&
        (!Number.isFinite(initialIntervalMs) || initialIntervalMs <= 0)
    ) {
        throw new RangeError("initialIntervalMs must be positive and finite");
    }
};

const notify = (fn: () => void): void =>
    runProtected(fn, (error) => console.error("Deploy watch callback failed:", error));

class DeployWatch {
    public readonly done: Promise<IDeployConfirmedResult>;
    public readonly deadline: number;
    public readonly startedAtMs?: number;
    public readonly initialIntervalMs?: number;
    public readonly intervalMs?: number;

    private resolve!: (result: IDeployConfirmedResult) => void;
    private reject!: (error: Error) => void;
    private detach?: () => void;
    private cancelTimeout?: TCancelTimer;
    private settled = false;
    private cancelled = false;
    private readonly timeoutMs: number;

    constructor(
        private readonly deployId: string,
        private readonly callbacks: IDeployWatchCallbacks,
        options: IDeployWatchOptions,
        public readonly reservationExpiresAtMs: number | undefined,
        detach: () => void,
        public readonly standalone: boolean,
    ) {
        const now = Date.now();
        this.detach = detach;
        this.initialIntervalMs = options.initialIntervalMs;
        this.intervalMs = options.initialIntervalMs === undefined ? options.intervalMs : undefined;
        this.startedAtMs = Number.isFinite(options.startedAtMs) ? options.startedAtMs : undefined;
        const timeoutMs = options.timeoutMs ?? DEPLOY_STATUS_POLLING_TIMEOUT;
        this.timeoutMs = Number.isNaN(timeoutMs) ? 0 : timeoutMs;
        this.deadline = now + this.timeoutMs;
        this.done = new Promise((resolve, reject) => {
            this.resolve = resolve;
            this.reject = reject;
        });
        void this.done.catch(() => undefined);
    }

    public get observationDeadline(): number {
        return Math.min(this.deadline, this.reservationExpiresAtMs ?? Infinity);
    }

    public armTimeout(): void {
        if (this.deadline < Infinity) {
            this.cancelTimeout = setLongTimeout(
                () => this.timeout(),
                Math.max(0, this.deadline - Date.now()),
            );
        }
    }

    public snapshot(snapshot: IDeployMonitorSnapshot): void {
        if (this.settled || this.observationDeadline <= Date.now()) return;
        this.emit(() => this.callbacks.onSnapshot?.(snapshot));
        if (snapshot.source !== null && !this.settled) this.deliverStatus(snapshot);
    }

    public status(snapshot: IDeployMonitorSnapshot): void {
        if (this.settled || this.observationDeadline <= Date.now()) return;
        this.deliverStatus(snapshot);
    }

    private emit(fn: () => void): void {
        if (!this.cancelled) notify(fn);
    }

    private deliverStatus(snapshot: IDeployMonitorSnapshot): void {
        this.emit(() => this.callbacks.onStatus?.({ ...snapshot.result }, snapshot.deployId));
    }

    private timeout(): void {
        this.finish(new DeployTimeoutError(this.deployId, this.timeoutMs));
    }

    public complete(snapshot: IDeployMonitorSnapshot, decidedAtMs: number): void {
        if (this.settled) {
            return;
        }

        if (this.deadline <= decidedAtMs) {
            this.timeout();
            return;
        }

        if ((this.reservationExpiresAtMs ?? Infinity) <= decidedAtMs) {
            return;
        }

        const { deployId, result, blockHash } = snapshot;
        if (isDeployVerdictStatus(result.status)) {
            const detail = "detail" in result ? result.detail : undefined;
            this.finish(new DeployVerdictError(deployId, result.status, detail), snapshot);
        } else {
            this.finish(blockHash && !this.standalone ? { deployId, blockHash } : { deployId }, snapshot);
        }
    }

    public finish(outcome: Outcome, snapshot?: IDeployMonitorSnapshot): void {
        if (this.settled) return;
        this.settled = true;
        this.cancelTimeout?.();
        this.detach?.();
        this.detach = undefined;

        if (outcome instanceof Error) {
            this.reject(outcome);
        } else {
            this.resolve(outcome);
        }

        if (outcome instanceof DeployWatchCancelledError) return;
        if (snapshot) {
            this.emit(() => this.callbacks.onSnapshot?.(snapshot));
            this.deliverStatus(snapshot);
        }
        if (outcome instanceof DeployVerdictError) {
            this.emit(() => this.callbacks.onVerdict?.(outcome));
        }
        if (outcome instanceof Error) {
            this.emit(() => this.callbacks.onError?.(outcome));
        } else {
            this.emit(() => this.callbacks.onConfirmed?.(outcome));
        }
    }

    public readonly cancel = (): void => {
        this.cancelled = true;
        this.finish(new DeployWatchCancelledError());
    };
}

class DeployMonitor {
    private readonly watches = new Set<DeployWatch>();
    private snapshot: IDeployMonitorSnapshot;
    private polling?: Polling;
    private deadline = -Infinity;
    private stopped = false;
    private readonly createdAt = Date.now();

    constructor(
        private readonly api: NodeApiAdapter,
        private readonly deployId: string,
        networkId: NetworkId,
        private readonly onStop: () => void,
    ) {
        this.snapshot = Object.freeze({
            deployId,
            networkId,
            source: null,
            result: Object.freeze({ status: DeployStatus.DEPLOYING }),
        });
    }

    public add(
        callbacks: IDeployWatchCallbacks,
        options: IDeployWatchOptions,
        reservationExpiresAtMs: number | undefined,
        standalone: boolean,
    ): IDeployWatchHandle {
        const watch = new DeployWatch(
            this.deployId, callbacks, options, reservationExpiresAtMs,
            () => {
                this.watches.delete(watch);
                this.updatePolling();
            },
            standalone,
        );
        this.watches.add(watch);
        watch.armTimeout();
        if (reservationExpiresAtMs === undefined) {
            watch.snapshot(this.snapshot);
        } else {
            const snapshot = this.snapshot;
            queueMicrotask(() => {
                if (this.snapshot === snapshot) watch.snapshot(snapshot);
            });
        }
        this.updatePolling(watch);
        return watch;
    }

    private updatePolling(joining?: DeployWatch): void {
        if (this.stopped) return;
        if (this.watches.size === 0) {
            this.stop();
            return;
        }
        const now = Date.now();
        const live = Array.from(this.watches).filter((watch) => watch.observationDeadline > now);
        if (live.length === 0) return;
        const owners = live.filter((watch) => watch.reservationExpiresAtMs !== undefined);
        const cadence = owners.length ? owners : live;
        const intervalMs = live.reduce<number | undefined>((interval, watch) => {
            if (watch.intervalMs === undefined || Number.isNaN(watch.intervalMs)) {
                if (watch.initialIntervalMs !== undefined) {
                    return interval;
                }

                return Math.min(interval ?? Infinity, 5_000);
            }
            return Math.min(interval ?? Infinity, watch.intervalMs);
        }, undefined);
        const defaults = cadence.filter(
            (watch): watch is DeployWatch & { initialIntervalMs: number } => watch.initialIntervalMs !== undefined,
        );
        const started = Math.max(...defaults.map((watch) => watch.startedAtMs ?? this.createdAt));
        this.deadline = Math.max(...live.map((watch) => watch.observationDeadline));
        const options = {
            intervalMs,
            initialIntervalMs: defaults.length
                ? Math.min(...defaults.map((watch) => watch.initialIntervalMs))
                : undefined,
            useDefaultIntervals: defaults.length > 0,
            startedAtMs: defaults.length ? started : this.createdAt,
            hasPeers: () => activeCount > 1,
            deadline: this.deadline,
            // Standalone fixed-interval watches only read on their regular ticks.
            finalCheckDeadline: Math.min(...live
                .filter((watch) => !watch.standalone || watch.initialIntervalMs !== undefined)
                .map((watch) => watch.observationDeadline)),
        };
        if (this.polling) {
            const joiningDeadline = joining?.standalone && joining.initialIntervalMs === undefined
                ? joining.deadline
                : undefined;
            this.polling.update(options, joiningDeadline);
        } else {
            this.polling = createPolling(
                this.api,
                this.deployId,
                () => !this.stopped && Date.now() < this.deadline,
                (status, source) => this.report(status, source),
                (error) => this.fail(error),
                options,
            );
            this.polling.start();
        }
    }

    private report(
        status: IDeployStatusResult & { blockHash?: string },
        source: DeployStatusSource,
    ): void {
        const now = Date.now();
        if (this.stopped || now >= this.deadline) return;

        const { blockHash: observedHash, ...result } = status;
        const finalized = result.status === DeployStatus.FINALIZED;
        if (finalized && (source !== "observer" || !observedHash?.trim())) return;
        const blockHash = finalized ? observedHash : observedHash ?? this.snapshot.blockHash;
        const previous = this.snapshot.result;
        const unchanged =
            previous.status === result.status &&
            this.snapshot.source === source &&
            blockHash === this.snapshot.blockHash &&
            ("detail" in previous ? previous.detail : undefined) ===
                ("detail" in result ? result.detail : undefined) &&
            ("errorMessage" in previous ? previous.errorMessage : undefined) ===
                ("errorMessage" in result ? result.errorMessage : undefined);
        if (unchanged) {
            for (const watch of Array.from(this.watches)) watch.status(this.snapshot);
            return;
        }

        const snapshot = Object.freeze({
            ...this.snapshot,
            source,
            result: Object.freeze(result),
            blockHash,
        });
        this.snapshot = snapshot;
        if (finalized || isDeployVerdictStatus(result.status)) {
            this.stop();
            for (const watch of this.watches) {
                watch.complete(snapshot, now);
            }
        } else {
            for (const watch of Array.from(this.watches)) watch.snapshot(snapshot);
        }
    }

    private fail(error: unknown): void {
        if (this.stopped) return;
        this.stop();
        const failure = error instanceof Error ? error : new Error(String(error));
        for (const watch of this.watches) watch.finish(failure);
    }

    private stop(): void {
        if (this.stopped) {
            return;
        }

        this.stopped = true;
        this.onStop();
        this.polling?.cancel();
    }
}

type ActiveMonitors = Map<string, DeployMonitor>;
const revisions = new WeakMap<INetworkContextInput["config"], Map<NetworkId, ActiveMonitors>>();
let activeCount = 0;

export const watchRustDeploy = (
    context: INetworkContextInput,
    deployId: string,
    callbacks: IDeployWatchCallbacks = {},
    options: IDeployWatchOptions = {},
    { reservationExpiresAtMs, standalone = false }: {
        reservationExpiresAtMs?: number;
        standalone?: boolean;
    } = {},
): IDeployWatchHandle => {
    validateInitialIntervalMs(options.initialIntervalMs);
    const connection = getConnectionRevision(context.config);
    const networks = revisions.get(connection) ?? new Map<NetworkId, ActiveMonitors>();
    revisions.set(connection, networks);
    const monitors = networks.get(context.networkId) ?? new Map<string, DeployMonitor>();
    networks.set(context.networkId, monitors);

    let monitor = monitors.get(deployId);
    if (!monitor) {
        monitor = new DeployMonitor(
            context.api,
            deployId,
            context.networkId,
            () => {
                activeCount--;
                monitors.delete(deployId);
                if (!monitors.size) {
                    networks.delete(context.networkId);
                }
            },
        );
        activeCount++;
        monitors.set(deployId, monitor);
    }

    return monitor.add(callbacks, options, reservationExpiresAtMs, standalone);
};
