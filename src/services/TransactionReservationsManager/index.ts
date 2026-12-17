import ItemManager from "@services/ItemManager";
import { IClosable } from "@domains/ClosableDomain";
import { DEPLOY_STATUS_POLLING_TIMEOUT } from "@config/index";
import ApiClientManager from "@domains/ApiClientManager";
import { NetworkId } from "@domains/Network";
import { NodeApiProfile } from "@domains/NodeApiProfile";
import { IDeployStatusResult } from "@domains/Deploy";
import { DeployVerdictError } from "@domains/CustomError";
import { ITransactionReservation } from "@domains/Transaction";
import DeployStatusPoller, {
    IDeployConfirmedResult,
    IDeployWatchCallbacks,
    IDeployWatchHandle,
    IDeployWatchOptions,
    validateInitialIntervalMs,
} from "@services/DeployStatusPoller";
import {
    EnsureExclusiveReservation,
    FailSubscriptionWhenInactive,
} from "@utils/decorators/transactionReservationsManager";
import { SkipWhenInactive } from "@utils/decorators";
import { runProtected, setLongTimeout, TCancelTimer } from "@utils/index";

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

type TBackgroundReleaseRunner = (release: () => Promise<void>) => Promise<void>;

export default class TransactionReservationsManager
    extends ItemManager<ITransactionReservation>
    implements IClosable
{
    private readonly watchers: Map<string, IDeployWatchHandle> = new Map();
    private readonly subscribers: Map<string, Set<IDeployWatchCallbacks>> =
        new Map();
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
    public add(id: string, reservation: ITransactionReservation): void {
        this.track(id, reservation);

        this.onAdded?.(reservation);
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
        this.getKnown(reservation.id);

        super.add(reservation.id, reservation);

        this.onReplaced?.(reservation);
    }

    public isExclusiveReservation(id: string): boolean {
        return this.exclusiveIds.has(id);
    }

    public async runExclusive<T>(
        id: string,
        operation: () => Promise<T>,
    ): Promise<T> {
        this.getKnown(id);

        this.exclusiveIds.add(id);
        this.cancelWatch(id);
        this.clearExpiration(id);

        try {
            return await operation();
        } finally {
            this.exclusiveIds.delete(id);
            this.rearm(id);
        }
    }

    private untrack(id: string): ITransactionReservation {
        const targetReservation: ITransactionReservation = super.remove(id);

        this.stopWatch(id);
        this.clearExpiration(id);

        return targetReservation;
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

    @FailSubscriptionWhenInactive
    public subscribe(
        reservationId: string,
        callbacks: IDeployWatchCallbacks,
    ): () => void {
        const reservationSubscribers: Set<IDeployWatchCallbacks> =
            this.subscribers.get(reservationId) ?? new Set();

        reservationSubscribers.add(callbacks);
        this.subscribers.set(reservationId, reservationSubscribers);

        return () => {
            reservationSubscribers.delete(callbacks);
        };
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

        this.subscribers.clear();
        this.clear();
    }

    private track(id: string, reservation: ITransactionReservation): void {
        super.add(id, reservation);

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
        const { deployId } = reservation.details;

        const context = ApiClientManager.getInstance().createNetworkContext(
            reservation.networkId,
        );
        const poller: DeployStatusPoller = new DeployStatusPoller(context);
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

        const handle: IDeployWatchHandle = poller.watch(
            deployId,
            {
                onStatus: (status: IDeployStatusResult, deployId: string) =>
                    this.notify(reservation.id, (callbacks) =>
                        callbacks.onStatus?.(status, deployId),
                    ),
                onConfirmed: (result: IDeployConfirmedResult) => {
                    this.notify(reservation.id, (callbacks) =>
                        callbacks.onConfirmed?.(result),
                    );

                    this.handleConfirmed(reservation);
                },
                onVerdict: (verdict: DeployVerdictError) => {
                    this.notify(reservation.id, (callbacks) =>
                        callbacks.onVerdict?.(verdict),
                    );

                    this.handleReleased(reservation, verdict);
                },
                onError: (error: Error) => {
                    this.notify(reservation.id, (callbacks) =>
                        callbacks.onError?.(error),
                    );

                    if (
                        !this.has(reservation.id) ||
                        this.pendingReleases.has(reservation)
                    ) {
                        this.stopWatch(reservation.id);

                        return;
                    }

                    this.handleFailed(reservation, error);
                },
            },
            watchOptions,
        );

        this.watchers.set(reservation.id, handle);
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
        reservationId: string,
        invoke: (callbacks: IDeployWatchCallbacks) => void,
    ): void {
        const invokeProtected = (callbacks: IDeployWatchCallbacks): void =>
            TransactionReservationsManager.runCallback(() => invoke(callbacks));

        if (this.watchCallbacks) {
            invokeProtected(this.watchCallbacks);
        }

        this.subscribers.get(reservationId)?.forEach(invokeProtected);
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

        this.watch(targetReservation);
        this.scheduleExpiration(targetReservation);
    }

    private cancelWatch(id: string): void {
        this.watchers.get(id)?.cancel();
        this.watchers.delete(id);
    }

    private stopWatch(id: string): void {
        this.cancelWatch(id);
        this.subscribers.delete(id);
    }

    private clearExpiration(id: string): void {
        const cancelTimer: TCancelTimer | undefined =
            this.expirationTimers.get(id);

        if (cancelTimer) {
            cancelTimer();
            this.expirationTimers.delete(id);
        }
    }

    private release(
        reservation: ITransactionReservation,
        notifyReleased: () => void,
        stopWatch: boolean = true,
    ): void {
        if (this.pendingReleases.has(reservation)) {
            return;
        }

        const { id } = reservation;

        this.pendingReleases.add(reservation);

        TransactionReservationsManager.runCallback(async () => {
            try {
                await this.runBackgroundRelease(async () => {
                    if (
                        !this.active ||
                        this.get(id) !== reservation ||
                        this.isExclusiveReservation(id)
                    ) {
                        return;
                    }

                    if (stopWatch) {
                        this.stopWatch(id);
                    }

                    this.clearExpiration(id);
                    this.items.delete(id);

                    await notifyReleased();
                });
            } finally {
                this.pendingReleases.delete(reservation);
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
            this.onFailed?.(reservation, error),
        );
    }
}
