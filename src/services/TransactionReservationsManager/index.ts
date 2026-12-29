import ItemManager from "@services/ItemManager";
import { IClosable } from "@domains/ClosableDomain";
import { DEPLOY_STATUS_POLLING_TIMEOUT } from "@config/index";
import ApiClientManager from "@domains/ApiClientManager";
import { NetworkId } from "@domains/Network";
import { NodeApiProfile } from "@domains/NodeApiProfile";
import { DeployStatus, IDeployStatusResult } from "@domains/Deploy";
import TransactionReservationFabric from "@fabrics/transactionReservation";
import {
    DeployExecutionError,
    DeployTimeoutError,
    DeployVerdictError,
    DomainClosedError,
    PosResultUnavailableError,
} from "@domains/CustomError";
import { ITransactionReservation } from "@domains/Transaction";
import DeployStatusPoller, {
    DeployWatchCancelledError,
    IDeployConfirmedResult,
    IDeployMonitorSnapshot,
    IDeployWatchCallbacks,
    IDeployWatchHandle,
    IDeployWatchOptions,
    validateInitialIntervalMs,
} from "@services/DeployStatusPoller";
import { EnsureExclusiveReservation } from "@utils/decorators/transactionReservationsManager";
import { SkipWhenInactive } from "@utils/decorators";
import { isDeployTerminalStatus, runProtected, setLongTimeout, TCancelTimer } from "@utils/index";

export interface ITransactionReservationsManagerOptions {
    onAdded?: (reservation: ITransactionReservation) => void;
    onReplaced?: (reservation: ITransactionReservation) => void;
    onRemoved?: (reservation: ITransactionReservation) => void;
    onConfirmed?: (reservation: ITransactionReservation) => void;
    onExpired?: (reservation: ITransactionReservation) => void;
    onFailed?: (reservation: ITransactionReservation, error: Error) => void;
    onReleased?: (
        reservation: ITransactionReservation,
        verdict: DeployVerdictError,
    ) => void;
    watchCallbacks?: IDeployWatchCallbacks;
    watchOptions?: IDeployWatchOptions;
}

interface Subscription {
    callbacks: IDeployWatchCallbacks;
    cancel?: () => void;
}

interface ReservationObservation {
    readonly deployId: string;
    readonly subscribers: Set<Subscription>;
    deferred: boolean;
    snapshot?: IDeployMonitorSnapshot;
    pendingSnapshot?: IDeployMonitorSnapshot;
    pendingOutcome?: IDeployConfirmedResult | DeployVerdictError;
    status?: IDeployStatusResult;
    confirmed?: IDeployConfirmedResult;
    error?: Error;
    verdictRelease?: "pending" | "releasing" | "complete";
}

type TBackgroundReleaseRunner = (release: () => Promise<void>) => Promise<void>;

export default class TransactionReservationsManager
    extends ItemManager<ITransactionReservation>
    implements IClosable
{
    private readonly watchers: Map<string, IDeployWatchHandle> = new Map();
    private readonly observations = new WeakMap<ITransactionReservation, ReservationObservation>();
    private readonly expirationTimers: Map<string, TCancelTimer> = new Map();
    private readonly exclusiveIds: Set<string> = new Set();
    private readonly pendingReleases: Set<ITransactionReservation> = new Set();
    private active: boolean = true;

    private readonly onAdded?: (reservation: ITransactionReservation) => void;
    private readonly onReplaced?: (
        reservation: ITransactionReservation,
    ) => void;
    private readonly onRemoved?: (reservation: ITransactionReservation) => void;
    private readonly onConfirmed?: (
        reservation: ITransactionReservation,
    ) => void;
    private readonly onExpired?: (reservation: ITransactionReservation) => void;
    private readonly onFailed?: (
        reservation: ITransactionReservation,
        error: Error,
    ) => void;
    private readonly onReleased?: (
        reservation: ITransactionReservation,
        verdict: DeployVerdictError,
    ) => void;
    private readonly watchCallbacks?: IDeployWatchCallbacks;
    private readonly watchOptions?: IDeployWatchOptions;
    private readonly runBackgroundRelease: TBackgroundReleaseRunner;

    constructor(
        reservations: ITransactionReservation[],
        options: ITransactionReservationsManagerOptions = {},
        runBackgroundRelease: TBackgroundReleaseRunner = (release) => release(),
    ) {
        super();

        validateInitialIntervalMs(options.watchOptions?.initialIntervalMs);

        this.onAdded = options.onAdded;
        this.onReplaced = options.onReplaced;
        this.onRemoved = options.onRemoved;
        this.onConfirmed = options.onConfirmed;
        this.onExpired = options.onExpired;
        this.onFailed = options.onFailed;
        this.onReleased = options.onReleased;
        this.watchCallbacks = options.watchCallbacks;
        this.runBackgroundRelease = runBackgroundRelease;
        this.watchOptions = { ...options.watchOptions };

        for (const reservation of reservations) {
            this.track(reservation.id, reservation);
        }
    }

    @SkipWhenInactive
    public add(id: string, reservation: ITransactionReservation, deferMonitoring = false): void {
        this.track(id, reservation, deferMonitoring);

        this.onAdded?.(TransactionReservationFabric.copy(reservation));
    }

    @SkipWhenInactive
    public startMonitoring(id: string): void {
        const reservation = this.get(id);
        if (!reservation) return;
        const operation = this.observations.get(reservation)!;
        if (!operation.deferred) return;
        operation.deferred = false;
        if (!this.isExclusiveReservation(id)) this.watch(reservation);
    }

    public getKnown(id: string): ITransactionReservation {
        const targetReservation: ITransactionReservation | null = this.get(id);

        if (!targetReservation) {
            throw new Error(
                `TransactionReservationsManager.getKnown: not found reservation ${id}`,
            );
        }

        return targetReservation;
    }

    @EnsureExclusiveReservation
    public replace(reservation: ITransactionReservation): void {
        const previous = this.getKnown(reservation.id);
        const sameOperation = previous.networkId === reservation.networkId &&
            previous.details.deployId === reservation.details.deployId;
        const operation = this.observations.get(previous)!;
        if (!sameOperation) this.detachSubscribers(operation);
        this.store(reservation, sameOperation ? operation : undefined);
        this.onReplaced?.(TransactionReservationFabric.copy(reservation));
    }

    public isExclusiveReservation(id: string): boolean {
        return this.exclusiveIds.has(id);
    }

    public async runExclusive<T>(
        id: string,
        operation: () => Promise<T>,
    ): Promise<T> {
        const reservation = this.getKnown(id);
        if (this.exclusiveIds.has(id)) {
            throw new Error("The reservation is already being updated");
        }

        this.exclusiveIds.add(id);
        const previous = this.observations.get(reservation)?.snapshot
            ? this.watchers.get(id)
            : undefined;
        if (!previous) this.cancelWatch(id);
        this.clearExpiration(id);

        try {
            return await operation();
        } finally {
            this.exclusiveIds.delete(id);
            this.watchers.delete(id);
            try {
                this.rearm(id);
            } finally {
                previous?.cancel();
            }
        }
    }

    private untrack(id: string): ITransactionReservation {
        this.stopWatch(id);
        this.clearExpiration(id);
        return super.remove(id);
    }

    public remove(id: string): ITransactionReservation {
        const targetReservation: ITransactionReservation = this.untrack(id);

        this.onRemoved?.(targetReservation);

        return targetReservation;
    }

    public getByNetworkId(networkId: NetworkId): ITransactionReservation[] {
        return this.getByFilter(
            (reservation: ITransactionReservation) =>
                reservation.networkId === networkId,
        );
    }

    public removeByNetworkId(networkId: NetworkId): ITransactionReservation[] {
        return this.getByNetworkId(networkId).map(
            (reservation: ITransactionReservation) =>
                this.untrack(reservation.id),
        );
    }

    public ensureUniqueDeployId(
        deployId: string,
        networkId: NetworkId,
        excludedReservationId?: string,
    ): void {
        const hasDuplicate: boolean = this.hasByFilter(
            (reservation: ITransactionReservation) =>
                reservation.details.deployId === deployId &&
                reservation.networkId === networkId &&
                reservation.id !== excludedReservationId,
        );

        if (hasDuplicate) {
            throw new Error(
                `TransactionReservationsManager.ensureUniqueDeployId: reservation for deploy ${deployId} already exists`,
            );
        }
    }

    public subscribe(
        reservationId: string,
        callbacks: IDeployWatchCallbacks,
        tracked?: ITransactionReservation,
    ): () => void {
        return this.attach(reservationId, { callbacks }, tracked);
    }

    public waitForExecution(tracked: ITransactionReservation): Promise<IDeployConfirmedResult> {
        return new Promise((resolve, reject) => {
            let finalized: Extract<IDeployStatusResult, { status: DeployStatus.FINALIZED }> | undefined;
            this.attach(tracked.id, {
                callbacks: {
                    onSnapshot: ({ result }) => {
                        finalized = result.status === DeployStatus.FINALIZED ? result : undefined;
                    },
                    onConfirmed: (result) => {
                        if (finalized?.executionUnavailable) {
                            reject(new PosResultUnavailableError(result.deployId));
                        } else if (finalized?.executionFailed) {
                            reject(new DeployExecutionError(result.deployId));
                        } else {
                            resolve(result);
                        }
                    },
                    onError: reject,
                },
                cancel: () => {
                    if (!this.active) {
                        reject(new DomainClosedError(this.constructor.name));
                    } else if (Date.now() >= tracked.expirationTime) {
                        reject(new DeployTimeoutError(
                            tracked.details.deployId,
                            tracked.expirationTime - tracked.details.timestamp.getTime(),
                        ));
                    } else {
                        reject(new DeployWatchCancelledError());
                    }
                },
            }, tracked);
        });
    }

    private attach(
        reservationId: string,
        subscription: Subscription,
        tracked?: ITransactionReservation,
    ): () => void {
        const { callbacks } = subscription;
        if (!this.active) {
            TransactionReservationsManager.runCallback(() =>
                callbacks.onError?.(new DomainClosedError(this.constructor.name)),
            );
            return () => {};
        }

        const current = this.get(reservationId);
        const target = tracked ?? current;
        const operation = target && this.observations.get(target);
        if (!operation) {
            subscription.cancel?.();
            return () => {};
        }

        const {
            subscribers,
            snapshot,
            status,
            confirmed,
            error,
            deployId,
            verdictRelease,
        } = operation;
        const terminalError =
            !verdictRelease || verdictRelease === "complete" ? error : undefined;
        const terminal = confirmed || terminalError;
        const attached = current && this.observations.get(current) === operation;

        if (!attached && !terminal && verdictRelease !== "releasing") {
            subscription.cancel?.();
            return () => {};
        }

        if (!terminal) subscribers.add(subscription);
        const replay = (callback: () => void): void => {
            if (this.active && (terminal || subscribers.has(subscription))) {
                TransactionReservationsManager.runCallback(callback);
            }
        };
        if (snapshot) replay(() => callbacks.onSnapshot?.(snapshot));
        if (status) replay(() => callbacks.onStatus?.({ ...status }, deployId));
        if (confirmed) replay(() => callbacks.onConfirmed?.({ ...confirmed }));
        if (error instanceof DeployVerdictError) {
            replay(() => callbacks.onVerdict?.(TransactionReservationsManager.copyVerdict(error)));
        }
        if (terminalError) {
            replay(() =>
                callbacks.onError?.(
                    terminalError instanceof DeployVerdictError
                        ? TransactionReservationsManager.copyVerdict(terminalError)
                        : terminalError,
                ),
            );
        }

        return () => { subscribers.delete(subscription); };
    }

    public getByAccountId(
        accountId: string,
        networkId: NetworkId,
    ): ITransactionReservation[] {
        return this.getByFilter(
            (reservation: ITransactionReservation) =>
                reservation.networkId === networkId &&
                reservation.accountId === accountId,
        );
    }

    public isActive(): boolean {
        return this.active;
    }

    @SkipWhenInactive
    public close(): void {
        this.active = false;

        for (const id of Array.from(this.watchers.keys())) {
            this.stopWatch(id);
        }

        for (const id of Array.from(this.expirationTimers.keys())) {
            this.clearExpiration(id);
        }

        for (const reservation of this.items.values()) {
            this.detachSubscribers(this.observations.get(reservation)!);
        }
        // Verdict waiters remain attached while deletion is in flight, after items.delete().
        for (const reservation of this.pendingReleases) {
            this.detachSubscribers(this.observations.get(reservation)!);
        }
        this.clear();
    }

    private store(
        input: ITransactionReservation,
        operation: ReservationObservation = {
            deployId: input.details.deployId,
            subscribers: new Set(),
            deferred: false,
        },
    ): ITransactionReservation {
        const stored = TransactionReservationFabric.copy(input);
        this.observations.set(input, operation);
        this.observations.set(stored, operation);
        super.add(stored.id, stored);
        return stored;
    }

    private track(id: string, input: ITransactionReservation, defer = false): void {
        if (id !== input.id || this.has(id)) throw new Error("Invalid or duplicate reservation ID");
        const reservation = this.store(input);
        this.observations.get(reservation)!.deferred = defer;
        this.watch(reservation);
        this.scheduleExpiration(reservation);
    }

    private static getWatchTimeoutMs(
        reservation: ITransactionReservation,
        profile: NodeApiProfile,
    ): number {
        if (profile !== NodeApiProfile.RUST) {
            return DEPLOY_STATUS_POLLING_TIMEOUT;
        }

        return Math.max(1, reservation.expirationTime - Date.now());
    }

    private watch(reservation: ITransactionReservation): void {
        const observed = this.observations.get(reservation)!;
        if (observed.deferred) return;

        const { deployId } = reservation.details;

        const manager = ApiClientManager.getInstance();
        const context = manager.createNetworkContext(reservation.networkId);
        if (context.api.getProfile() === NodeApiProfile.RUST &&
            reservation.expirationTime <= Date.now()) {
            return;
        }
        const watchOptions: IDeployWatchOptions = {
            ...this.watchOptions,
            startedAtMs: reservation.details.timestamp.getTime(),
            timeoutMs:
                this.watchOptions?.timeoutMs ??
                TransactionReservationsManager.getWatchTimeoutMs(
                    reservation,
                    context.api.getProfile(),
                ),
        };

        if (
            context.api.getProfile() === NodeApiProfile.RUST &&
            watchOptions.intervalMs === undefined &&
            watchOptions.initialIntervalMs === undefined
        ) {
            watchOptions.initialIntervalMs = DeployStatusPoller.getInitialIntervalMs(
                reservation.details.timestamp.getTime(),
            );
        }

        observed.error = undefined;
        let pairedStatus = false;
        const attached = (): boolean => this.active && this.watchers.get(reservation.id) === handle;
        const editing = (): boolean => attached() && this.isExclusiveReservation(reservation.id);
        const isCurrent = (): boolean => attached() && !this.isExclusiveReservation(reservation.id);
        const handle = manager.watchDeploy(
            context,
            deployId,
            {
                onSnapshot: (snapshot) => {
                    if (editing() && isDeployTerminalStatus(snapshot.result.status)) {
                        observed.pendingSnapshot = snapshot;
                    }
                    if (!isCurrent()) return;
                    pairedStatus = snapshot.source !== null;
                    this.publishSnapshot(observed, snapshot);
                },
                onStatus: (status, deployId) => {
                    if (!isCurrent()) return;
                    if (pairedStatus) {
                        pairedStatus = false;
                        return;
                    }
                    observed.status = { ...status };
                    this.notify(observed, (callbacks) =>
                        callbacks.onStatus?.({ ...status }, deployId),
                    );
                },
                onConfirmed: (result: IDeployConfirmedResult) => {
                    if (editing()) observed.pendingOutcome = result;
                    else if (isCurrent()) this.publishOutcome(reservation, observed, result);
                },
                onVerdict: (verdict: DeployVerdictError) => {
                    if (editing()) observed.pendingOutcome = verdict;
                    else if (isCurrent() && !observed.error) {
                        this.publishOutcome(reservation, observed, verdict);
                        if (isCurrent()) this.cancelWatch(reservation.id);
                    }
                },
                onError: (error: Error) => {
                    if (!isCurrent() || observed.error) return;
                    observed.error = error;
                    this.notify(observed, (callbacks) => callbacks.onError?.(error));
                    if (!isCurrent()) return;
                    if (this.pendingReleases.has(reservation)) {
                        this.stopWatch(reservation.id);
                    } else {
                        this.handleFailed(reservation, error);
                    }
                },
            },
            watchOptions,
            reservation.expirationTime,
        );

        this.watchers.set(reservation.id, handle);
    }

    private publishSnapshot(observed: ReservationObservation, snapshot: IDeployMonitorSnapshot): void {
        if (observed.snapshot === snapshot) return;
        observed.snapshot = snapshot;
        observed.status = snapshot.source !== null ? snapshot.result : undefined;
        this.notify(observed, (callbacks, subscribed) => {
            TransactionReservationsManager.runCallback(() => callbacks.onSnapshot?.(snapshot));
            if (snapshot.source !== null && subscribed()) {
                return callbacks.onStatus?.({ ...snapshot.result }, snapshot.deployId);
            }
        });
    }

    private publishOutcome(
        reservation: ITransactionReservation,
        observed: ReservationObservation,
        result: IDeployConfirmedResult | DeployVerdictError,
    ): void {
        if (result instanceof DeployVerdictError) {
            observed.error = TransactionReservationsManager.copyVerdict(result);
            observed.verdictRelease = "pending";
            this.notify(observed, (callbacks) =>
                callbacks.onVerdict?.(TransactionReservationsManager.copyVerdict(result)),
            );
            this.handleReleased(reservation, TransactionReservationsManager.copyVerdict(result));
        } else {
            if (!observed.confirmed) {
                observed.confirmed = { ...result };
                this.notify(observed, (callbacks) =>
                    callbacks.onConfirmed?.({ ...result }),
                );
            }

            this.handleConfirmed(reservation);
        }
    }

    private static copyVerdict(verdict: DeployVerdictError): DeployVerdictError {
        return new DeployVerdictError(verdict.deployId, verdict.state, verdict.detail);
    }

    private static runCallback(callback: () => void): void {
        runProtected(callback, (error: unknown) =>
            console.error(
                "TransactionReservationsManager: callback failed:",
                error,
            ),
        );
    }

    private notify(
        { subscribers }: ReservationObservation,
        invoke: (callbacks: IDeployWatchCallbacks, subscribed: () => boolean) => void,
    ): void {
        const batch = Array.from(subscribers);
        const global = this.watchCallbacks;
        if (global && this.active) {
            TransactionReservationsManager.runCallback(() => invoke(global, () => this.active));
        }
        for (const subscription of batch) {
            const subscribed = (): boolean => this.active && subscribers.has(subscription);
            if (subscribed()) {
                TransactionReservationsManager.runCallback(() => invoke(subscription.callbacks, subscribed));
            }
        }
    }

    private scheduleExpiration(reservation: ITransactionReservation): void {
        const delay: number = reservation.expirationTime - Date.now();

        if (delay <= 0) {
            this.handleExpired(reservation);

            return;
        }

        const cancelTimer: TCancelTimer = setLongTimeout(
            () => this.handleExpired(reservation),
            delay,
        );

        this.expirationTimers.set(reservation.id, cancelTimer);
    }

    @SkipWhenInactive
    private rearm(id: string): void {
        const targetReservation: ITransactionReservation | null = this.get(id);

        if (!targetReservation) {
            return;
        }

        // The watch already checked the decision time against the deadline.
        // Only same-operation replacements retain this observation.
        const observed = this.observations.get(targetReservation)!;
        if (observed.pendingOutcome) {
            const { pendingSnapshot, pendingOutcome } = observed;
            delete observed.pendingSnapshot;
            delete observed.pendingOutcome;
            if (pendingSnapshot) this.publishSnapshot(observed, pendingSnapshot);
            this.publishOutcome(targetReservation, observed, pendingOutcome);
            return;
        }
        if (this.releaseObservedOutcome(targetReservation)) return;
        this.watch(targetReservation);
        this.scheduleExpiration(targetReservation);
    }

    private releaseObservedOutcome(reservation: ITransactionReservation): boolean {
        const observation = this.observations.get(reservation);
        if (observation?.confirmed) {
            this.handleConfirmed(reservation);
        } else if (observation?.error instanceof DeployVerdictError) {
            const verdict = TransactionReservationsManager.copyVerdict(observation.error);
            this.release(reservation, () => this.onReleased?.(reservation, verdict));
        } else {
            return false;
        }
        return true;
    }

    private cancelWatch(id: string): void {
        this.watchers.get(id)?.cancel();
        this.watchers.delete(id);
    }

    private stopWatch(id: string): void {
        this.cancelWatch(id);
        const reservation = this.get(id);
        if (reservation) this.detachSubscribers(this.observations.get(reservation)!);
    }

    private detachSubscribers(observed: ReservationObservation): void {
        if (!this.active || observed.verdictRelease === "pending" || (!observed.confirmed && !observed.error)) {
            for (const subscription of observed.subscribers) subscription.cancel?.();
        }
        observed.subscribers.clear();
    }

    private clearExpiration(id: string): void {
        const cancelTimer: TCancelTimer | undefined =
            this.expirationTimers.get(id);

        if (cancelTimer) {
            cancelTimer();
            this.expirationTimers.delete(id);
        }
    }

    private publishReleasedVerdict(observed: ReservationObservation): void {
        const { error } = observed;

        if (!(error instanceof DeployVerdictError)) {
            return;
        }

        observed.verdictRelease = "complete";
        this.notify(observed, (callbacks) =>
            callbacks.onError?.(TransactionReservationsManager.copyVerdict(error)),
        );
        observed.subscribers.clear();
    }

    private release(
        reservation: ITransactionReservation,
        notifyReleased: () => void,
        stopWatch: boolean = true,
    ): void {
        const { id } = reservation;
        if (this.pendingReleases.has(reservation) || this.isExclusiveReservation(id)) {
            return;
        }

        this.pendingReleases.add(reservation);
        const observed = this.observations.get(reservation);
        let released = false;
        let deferredByUpdate = false;

        TransactionReservationsManager.runCallback(async () => {
            try {
                await this.runBackgroundRelease(async () => {
                    if (
                        !this.active ||
                        this.get(id) !== reservation
                    ) {
                        return;
                    }
                    if (this.isExclusiveReservation(id)) {
                        deferredByUpdate = true;
                        return;
                    }

                    if (observed?.verdictRelease === "pending") {
                        observed.verdictRelease = "releasing";
                        this.cancelWatch(id);
                    } else if (stopWatch) {
                        this.stopWatch(id);
                    }

                    this.clearExpiration(id);
                    released = this.items.delete(id);

                    await notifyReleased();
                });
            } finally {
                this.pendingReleases.delete(reservation);

                if (released && observed?.verdictRelease === "releasing") {
                    this.publishReleasedVerdict(observed);
                }

                if (deferredByUpdate && this.active && this.get(id) === reservation &&
                    !this.isExclusiveReservation(id)) {
                    this.release(reservation, notifyReleased, stopWatch);
                }
            }
        });
    }

    private handleConfirmed(reservation: ITransactionReservation): void {
        this.release(reservation, () => this.onConfirmed?.(reservation));
    }

    private handleExpired(reservation: ITransactionReservation): void {
        this.release(reservation, () => this.onExpired?.(reservation));
    }

    private handleReleased(
        reservation: ITransactionReservation,
        verdict: DeployVerdictError,
    ): void {
        this.release(
            reservation,
            () => this.onReleased?.(reservation, verdict),
            false,
        );
    }

    private handleFailed(
        reservation: ITransactionReservation,
        error: Error,
    ): void {
        this.stopWatch(reservation.id);

        TransactionReservationsManager.runCallback(() =>
            this.onFailed?.(TransactionReservationFabric.copy(reservation), error),
        );
    }
}
