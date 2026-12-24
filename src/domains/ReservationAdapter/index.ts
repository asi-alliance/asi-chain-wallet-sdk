import type { IReadOptions } from "@services/ReadRateLimiter";
import StorageManager from "@services/StorageManager";
import StorageAccessGuard from "@services/StorageAccessGuard";
import TransactionReservationsManager, {
    ITransactionReservationsManagerOptions,
} from "@services/TransactionReservationsManager";
import {
    ISerializedTransactionReservationPrivateData,
    ITransactionReservation,
    ITransactionReservationInput,
    Transaction,
} from "@domains/Transaction";
import Wallet from "@domains/Wallet";
import SecretsProvider from "@domains/SecretsProvider";
import { NetworkId } from "@domains/Network";
import ApiClientManager from "@domains/ApiClientManager";
import ApiServiceRegistry from "@domains/ApiServiceRegistry";
import NodeApiAdapter from "@domains/NodeApiAdapter";
import NodeApiProvider from "@domains/NodeApiProvider";
import type { INodePhloBounds } from "@domains/NetworkSession";
import { ITransactionReservationsStorageRecord } from "@domains/TransactionReservationsStorageRepository";
import {
    DEFAULT_POS_PHLO_LIMIT,
    DEPLOY_PENDING_EXPIRATION_TIME,
    RESERVATION_EXPIRATION_TIME,
    SUBMISSION_SETTLE_TIMEOUT_MS,
} from "@config/index";
import { NodeApiProfile } from "@domains/NodeApiProfile";
import { createRustBondDeploy, createRustWithdrawDeploy } from "@domains/Deploy/factory/rust";
import type { TPosResult } from "@domains/Deploy/posResult";
import { createPosResultReader, ensureValidatorProfile } from "@services/ValidatorOperation";
import { IDeployWatchCallbacks } from "@services/DeployStatusPoller";
import { IBalanceData } from "@services/AssetsService";
import Account from "@domains/Account";
import { ITransferDetails, TDeployDetails } from "@services/TransactionService";
import { SignedResult } from "@services/Signer";
import CryptoService, { EncryptedData } from "@services/Crypto";
import TransactionReservationFabric, {
    TCreateTransactionReservationPayload,
    TWithNativeTokenDecimals,
} from "@fabrics/transactionReservation";
import { createDeployPhlo, IDeployPhlo } from "@fabrics/deployPhlo";
import {
    CorruptedDataSource,
    DeploySubmissionRejectedError,
    DeployVerdictError,
    DomainClosedError,
    IErrorContext,
    ReservationAction,
    WalletAction,
    WalletActionInProgressError,
} from "@domains/CustomError";
import ReservationOperationGuardService from "@services/ReservationOperationGuard";
import KeyedLifecycleGuardService from "@services/KeyedLifecycleGuard";
import { EnsureReservationsManagerActive } from "@utils/decorators/reservationAdapter";
import {
    ensureValid,
    isUint256,
    isRestorableReservationData,
    isSerializedReservationPrivateData,
    parseDecryptedJson,
    runProtected,
    validatePhloSettings,
    validatePositiveAmount,
    validateReservationPayload,
    validateReservationUpdateTarget,
} from "@utils/index";

export interface IReservedOperationResult {
    deployId: string;
    subscribe: (callbacks: IDeployWatchCallbacks) => () => void;
}

export interface IValidatorOperationResult extends IReservedOperationResult {
    getPosResult(): Promise<TPosResult>;
}

export type TValidatorDeployDetails = Omit<TDeployDetails, "term"> & (
    | { kind: "bond"; stake: bigint }
    | { kind: "withdraw" }
);

export interface IReservationAdapterOptions
    extends ITransactionReservationsManagerOptions {
    onReleaseFailed?: (
        reservation: ITransactionReservation,
        error: unknown,
    ) => void;
}

export default class ReservationAdapter {
    private static readonly operationsGuard: ReservationOperationGuardService =
        ReservationOperationGuardService.getInstance();
    private static readonly submissionsGuard: KeyedLifecycleGuardService =
        new KeyedLifecycleGuardService();

    private readonly reservationsManager: TransactionReservationsManager;
    private readonly validatorReads = new AbortController();

    constructor(
        reservations: ITransactionReservationInput[],
        options: IReservationAdapterOptions = {},
    ) {
        this.reservationsManager = new TransactionReservationsManager(
            reservations.map((reservation: ITransactionReservationInput) =>
                ReservationAdapter.withNetworkPrecision(reservation),
            ),
            {
                ...options,
                onConfirmed: (reservation: ITransactionReservation) =>
                    ReservationAdapter.releaseAndNotify(
                        reservation,
                        options.onReleaseFailed,
                        () => options.onConfirmed?.(reservation),
                    ),
                onExpired: (reservation: ITransactionReservation) =>
                    ReservationAdapter.releaseAndNotify(
                        reservation,
                        options.onReleaseFailed,
                        () => options.onExpired?.(reservation),
                    ),
                onReleased: (
                    reservation: ITransactionReservation,
                    verdict: DeployVerdictError,
                ) =>
                    ReservationAdapter.releaseAndNotify(
                        reservation,
                        options.onReleaseFailed,
                        () => options.onReleased?.(reservation, verdict),
                    ),
            },
            StorageAccessGuard.runSharedWhenAvailable,
        );
    }

    private static runConsumerCallback(callback: () => void): void {
        runProtected(callback, (error: unknown) =>
            console.error("ReservationAdapter: callback failed:", error),
        );
    }

    private static reportDeleteFailure(error: unknown): void {
        console.error(
            "ReservationAdapter: failed to delete released reservation:",
            error,
        );
    }

    private static async releaseAndNotify(
        reservation: ITransactionReservation,
        onReleaseFailed: IReservationAdapterOptions["onReleaseFailed"],
        notifyReleased: () => void,
    ): Promise<void> {
        try {
            await StorageManager.deleteTransactionReservation(reservation.id);
        } catch (error: unknown) {
            ReservationAdapter.reportDeleteFailure(error);

            ReservationAdapter.runConsumerCallback(() =>
                onReleaseFailed?.(reservation, error),
            );

            return;
        }

        ReservationAdapter.runConsumerCallback(notifyReleased);
    }

    private async ensureSufficientBalance(
        account: Account,
        amount: bigint,
        { context }: IErrorContext,
    ): Promise<void> {
        const isSufficientBalance: boolean =
            await this.validateSufficientBalance(account, amount);

        if (!isSufficientBalance) {
            throw new Error(`${context}: Insufficient balance`);
        }
    }

    public async validateSufficientBalance(
        account: Account,
        amount: bigint,
    ): Promise<boolean> {
        const networkId: NetworkId =
            ApiClientManager.getInstance().getCurrentNetworkId();

        const totalReservedAmount: bigint =
            this.getReservedAmount(account.getId(), networkId) + amount;
        const remoteBalance: bigint =
            (await account.getNativeBalance()).amount;

        return remoteBalance - totalReservedAmount >= 0n;
    }

    private static getNodeApiProfile(networkId: NetworkId): NodeApiProfile {
        return ApiClientManager.getInstance().getNetwork(networkId).config
            .nodeApiProfile;
    }

    private static getReservationLifetime(networkId: NetworkId): number {
        return ReservationAdapter.getNodeApiProfile(networkId) ===
            NodeApiProfile.RUST
            ? DEPLOY_PENDING_EXPIRATION_TIME
            : RESERVATION_EXPIRATION_TIME;
    }

    private static getReservationExpirationTime(networkId: NetworkId): number {
        return Date.now() + ReservationAdapter.getReservationLifetime(networkId);
    }

    private static getEffectiveExpirationTime(
        privateData: ISerializedTransactionReservationPrivateData,
        networkId: NetworkId,
    ): number {
        if (
            ReservationAdapter.getNodeApiProfile(networkId) !==
            NodeApiProfile.RUST
        ) {
            return privateData.expirationTime;
        }

        const createdAt: number = Date.parse(privateData.details.timestamp);

        if (
            !Number.isFinite(createdAt) ||
            privateData.expirationTime <= Date.now()
        ) {
            return privateData.expirationTime;
        }

        return Math.max(
            privateData.expirationTime,
            createdAt + DEPLOY_PENDING_EXPIRATION_TIME,
        );
    }

    private static getNetworkPrecision(networkId: NetworkId): number {
        return ApiClientManager.getInstance().getNetwork(networkId).config
            .nativeTokenDecimals;
    }

    private static withNetworkPrecision<
        T extends { networkId: NetworkId; nativeTokenDecimals?: number },
    >(value: T): TWithNativeTokenDecimals<T> {
        return {
            ...value,
            nativeTokenDecimals:
                value.nativeTokenDecimals ??
                ReservationAdapter.getNetworkPrecision(value.networkId),
        };
    }

    public async add(
        wallet: Wallet,
        payload: TCreateTransactionReservationPayload,
        passwordProvider?: SecretsProvider,
        deferMonitoring = false,
    ): Promise<ITransactionReservation> {
        ensureValid(validateReservationPayload(payload), {
            context: "ReservationAdapter.add",
        });

        return wallet.runAccountOperation(payload.account.getId(), () =>
            ReservationAdapter.operationsGuard.runReservationAction(
                ReservationAction.ADD,
                {
                    accountId: payload.account.getId(),
                    networkId: payload.networkId,
                    deployId: payload.deployId,
                },
                async () => {
                    this.reservationsManager.ensureUniqueDeployId(
                        payload.deployId,
                        payload.networkId,
                    );

                    await this.ensureSufficientBalance(
                        payload.account,
                        payload.pendingAmount,
                        { context: "ReservationAdapter.add" },
                    );

                    const reservation: ITransactionReservation =
                        TransactionReservationFabric.create({
                            ...ReservationAdapter.withNetworkPrecision(payload),
                            expirationTime:
                                payload.expirationTime ??
                                ReservationAdapter.getReservationExpirationTime(
                                    payload.networkId,
                                ),
                        });

                    await this.persistReservation(
                        reservation,
                        wallet,
                        passwordProvider,
                    );

                    this.reservationsManager.add(reservation.id, reservation, deferMonitoring);

                    return reservation;
                },
            ),
        );
    }

    public startMonitoring(id: string): void {
        this.reservationsManager.startMonitoring(id);
    }

    public async update(
        wallet: Wallet,
        reservationId: ITransactionReservation["id"],
        payload: TCreateTransactionReservationPayload,
        passwordProvider?: SecretsProvider,
    ): Promise<ITransactionReservation> {
        ensureValid(validateReservationPayload(payload), {
            context: "ReservationAdapter.update",
        });

        return wallet.runAccountOperation(payload.account.getId(), () =>
            ReservationAdapter.operationsGuard.runReservationAction(
                ReservationAction.UPDATE,
                {
                    accountId: payload.account.getId(),
                    networkId: payload.networkId,
                    deployId: payload.deployId,
                    reservationId,
                },
                () =>
                    this.reservationsManager.runExclusive(
                        reservationId,
                        async () => {
                            const currentReservation: ITransactionReservation =
                                this.reservationsManager.getKnown(
                                    reservationId,
                                );

                            ensureValid(
                                validateReservationUpdateTarget(
                                    currentReservation,
                                    payload,
                                ),
                                { context: "ReservationAdapter.update" },
                            );

                            this.reservationsManager.ensureUniqueDeployId(
                                payload.deployId,
                                payload.networkId,
                                reservationId,
                            );

                            const pendingAmountDelta: bigint =
                                payload.pendingAmount -
                                BigInt(currentReservation.pendingAmount);

                            await this.ensureSufficientBalance(
                                payload.account,
                                pendingAmountDelta,
                                { context: "ReservationAdapter.update" },
                            );

                            const reservation: ITransactionReservation =
                                TransactionReservationFabric.create(
                                    {
                                        ...ReservationAdapter.withNetworkPrecision(
                                            payload,
                                        ),
                                        expirationTime:
                                            payload.expirationTime ??
                                            ReservationAdapter.getReservationExpirationTime(
                                                payload.networkId,
                                            ),
                                    },
                                    reservationId,
                                );

                            await this.updatePersistedReservation(
                                reservation,
                                wallet,
                                passwordProvider,
                            );

                            this.reservationsManager.replace(reservation);

                            return reservation;
                        },
                    ),
            ),
        );
    }

    public async remove(
        id: ITransactionReservation["id"],
    ): Promise<ITransactionReservation> {
        const targetReservation: ITransactionReservation =
            this.reservationsManager.getKnown(id);

        return ReservationAdapter.operationsGuard.runReservationAction(
            ReservationAction.REMOVE,
            {
                accountId: targetReservation.accountId,
                networkId: targetReservation.networkId,
                reservationId: id,
            },
            () =>
                this.reservationsManager.runExclusive(id, async () => {
                    await StorageManager.deleteTransactionReservation(id);

                    return this.reservationsManager.remove(id);
                }),
        );
    }

    public getReservation(
        id: ITransactionReservation["id"],
    ): ITransactionReservation {
        return TransactionReservationFabric.copy(this.reservationsManager.getKnown(id));
    }

    private static async readPrivateData(
        record: ITransactionReservationsStorageRecord,
        dataKeySecret: string,
    ): Promise<unknown> {
        const decrypted: string = await CryptoService.decryptWithPassword(
            record.encryptedData,
            dataKeySecret,
        );

        return parseDecryptedJson(
            decrypted,
            CorruptedDataSource.RESERVATION_DATA,
            isSerializedReservationPrivateData,
        );
    }

    public static async create(
        wallet: Wallet,
        passwordProvider?: SecretsProvider,
        options?: IReservationAdapterOptions,
    ): Promise<ReservationAdapter> {
        const knownNetworkIds: Set<NetworkId> = new Set(
            ApiClientManager.getInstance().getNetworkIds(),
        );
        const signerId: string = wallet.getSigner().getId();

        const dataKeySecret: string = await wallet
            .getSigner()
            .resolveDataKey(passwordProvider);

        await ReservationAdapter.submissionsGuard.drain(
            signerId,
            SUBMISSION_SETTLE_TIMEOUT_MS,
        );

        if (
            ReservationAdapter.submissionsGuard.hasPendingOperations(signerId)
        ) {
            throw new WalletActionInProgressError(
                WalletAction.SUBMIT_DEPLOY,
                signerId,
            );
        }

        const records: ITransactionReservationsStorageRecord[] =
            await StorageManager.getTransactionReservationsBySignerId(signerId);

        const reservations: ITransactionReservation[] = [];

        for (const record of records) {
            const privateData: unknown =
                await ReservationAdapter.readPrivateData(record, dataKeySecret);

            if (!isSerializedReservationPrivateData(privateData)) {
                await StorageManager.deleteTransactionReservation(record.id);

                continue;
            }

            const restorableData: ISerializedTransactionReservationPrivateData =
                {
                    ...privateData,
                    expirationTime: knownNetworkIds.has(record.networkId)
                        ? ReservationAdapter.getEffectiveExpirationTime(
                              privateData,
                              record.networkId,
                          )
                        : privateData.expirationTime,
                };

            if (
                !isRestorableReservationData(
                    restorableData,
                    record.networkId,
                    knownNetworkIds,
                )
            ) {
                await StorageManager.deleteTransactionReservation(record.id);

                continue;
            }

            reservations.push(
                TransactionReservationFabric.fromStorage(
                    record,
                    restorableData,
                ),
            );
        }

        return new ReservationAdapter(reservations, options);
    }

    private getReservedAmount(accountId: string, networkId: NetworkId): bigint {
        const reservations: ITransactionReservation[] =
            this.reservationsManager.getByAccountId(accountId, networkId);

        return reservations.reduce(
            (sum: bigint, reservation: ITransactionReservation) =>
                sum + BigInt(reservation.pendingAmount),
            0n,
        );
    }

    public async getBalance(
        account: Account,
        options?: IReadOptions,
    ): Promise<IBalanceData> {
        const networkId: NetworkId =
            ApiClientManager.getInstance().getCurrentNetworkId();

        const balance: IBalanceData = await account.getNativeBalance(options);

        const reserved: bigint = this.getReservedAmount(
            account.getId(),
            networkId,
        );

        const available: bigint = balance.amount - reserved;

        return {
            ...balance,
            amount: available > 0n ? available : 0n,
        };
    }

    public getReservations(): ITransactionReservation[] {
        return this.reservationsManager.getByNetworkId(
            ApiClientManager.getInstance().getCurrentNetworkId(),
        ).map(TransactionReservationFabric.copy);
    }

    public getOutgoingPendingTransactions(account: Account): Transaction[] {
        const networkId: NetworkId =
            ApiClientManager.getInstance().getCurrentNetworkId();

        const reservations: ITransactionReservation[] =
            this.reservationsManager.getByAccountId(account.getId(), networkId);

        return reservations.map((reservation: ITransactionReservation) =>
            TransactionReservationFabric.toPendingTransaction(
                reservation,
                account.getAddress(),
            ),
        );
    }

    public hasNetworkReservations(networkId: NetworkId): boolean {
        return this.reservationsManager.getByNetworkId(networkId).length > 0;
    }

    public async removeNetworkReservations(
        networkId: NetworkId,
    ): Promise<void> {
        const reservations: ITransactionReservation[] =
            this.reservationsManager.removeByNetworkId(networkId);

        await StorageManager.deleteMultipleTransactionReservations(
            reservations.map(
                (reservation: ITransactionReservation) => reservation.id,
            ),
        );
    }

    public dispose(): void {
        this.validatorReads.abort();
        this.reservationsManager.close();
    }

    private async encryptReservationData(
        reservation: ITransactionReservation,
        wallet: Wallet,
        passwordProvider?: SecretsProvider,
    ): Promise<EncryptedData> {
        const privateData: ISerializedTransactionReservationPrivateData =
            TransactionReservationFabric.toPrivateData(reservation);

        const dataKeySecret: string = await wallet
            .getSigner()
            .resolveDataKey(passwordProvider);

        return CryptoService.encryptWithPassword(
            JSON.stringify(privateData),
            dataKeySecret,
        );
    }

    private async persistReservation(
        reservation: ITransactionReservation,
        wallet: Wallet,
        passwordProvider?: SecretsProvider,
    ): Promise<void> {
        const encryptedData: EncryptedData = await this.encryptReservationData(
            reservation,
            wallet,
            passwordProvider,
        );

        await StorageManager.saveTransactionReservation({
            id: reservation.id,
            networkId: reservation.networkId,
            signerId: wallet.getSigner().getId(),
            encryptedData,
        });
    }

    private async updatePersistedReservation(
        reservation: ITransactionReservation,
        wallet: Wallet,
        passwordProvider?: SecretsProvider,
    ): Promise<void> {
        const encryptedData: EncryptedData = await this.encryptReservationData(
            reservation,
            wallet,
            passwordProvider,
        );

        await StorageManager.updateTransactionReservation(reservation.id, {
            encryptedData,
        });
    }

    private async settleFailedSubmission(
        reservation: ITransactionReservation,
        error: unknown,
    ): Promise<void> {
        if (
            error instanceof DeploySubmissionRejectedError ||
            error instanceof DomainClosedError
        ) {
            await StorageManager.deleteTransactionReservation(
                reservation.id,
            ).catch(ReservationAdapter.reportDeleteFailure);

            return;
        }

        this.reservationsManager.add(reservation.id, reservation);
    }

    @EnsureReservationsManagerActive
    private submit(signedDeploy: SignedResult): Promise<string> {
        return ApiServiceRegistry.getInstance().transactions.submitSignedDeploy(
            signedDeploy,
        );
    }

    private async reserveAndSubmit(
        wallet: Wallet,
        signedDeploy: SignedResult,
        reservation: ITransactionReservation,
        passwordProvider?: SecretsProvider,
    ): Promise<IReservedOperationResult> {
        await ReservationAdapter.submissionsGuard.track(
            wallet.getSigner().getId(),
            async () => {
                await this.persistReservation(
                    reservation,
                    wallet,
                    passwordProvider,
                );

                try {
                    await this.submit(signedDeploy);
                } catch (error: unknown) {
                    await this.settleFailedSubmission(reservation, error);

                    throw error;
                }
            },
        );

        this.reservationsManager.add(reservation.id, reservation);

        return {
            deployId: reservation.details.deployId,
            subscribe: (callbacks: IDeployWatchCallbacks) =>
                this.reservationsManager.subscribe(reservation.id, callbacks, reservation),
        };
    }

    private static resolveDeployPhlo(
        api: NodeApiAdapter,
        phlo: Pick<TDeployDetails, "phloLimit" | "phloPrice">,
        { minPhloPrice, maxPhloLimit }: INodePhloBounds,
        { context }: IErrorContext,
    ): IDeployPhlo {
        ensureValid(
            validatePhloSettings(phlo, {
                maxPhloPrice: api.getMaxPhloPrice(),
                minPhloPrice,
                maxPhloLimit,
            }),
            { context },
        );

        return createDeployPhlo(phlo, minPhloPrice, maxPhloLimit);
    }

    public static getTransferGasReserve(
        phlo: Pick<TDeployDetails, "phloLimit" | "phloPrice"> = {},
    ): bigint {
        const nodeApiProvider: NodeApiProvider = NodeApiProvider.getInstance();
        const api: NodeApiAdapter = nodeApiProvider.getApi();

        const { maxPhloCharge }: IDeployPhlo =
            ReservationAdapter.resolveDeployPhlo(
                api,
                phlo,
                nodeApiProvider.getNetworkSession().getKnownPhloBounds(),
                { context: "ReservationAdapter.getTransferGasReserve" },
            );

        return api.getTransferGasReserve(maxPhloCharge);
    }

    public async transfer(
        wallet: Wallet,
        accountId: string,
        details: ITransferDetails,
        passwordProvider?: SecretsProvider,
    ): Promise<IReservedOperationResult> {
        const networkId: NetworkId =
            ApiClientManager.getInstance().getCurrentNetworkId();

        const nativeTokenDecimals: number =
            ReservationAdapter.getNetworkPrecision(networkId);

        const transferDetails: ITransferDetails = { ...details };

        return wallet.runAccountOperation(accountId, (account: Account) =>
            ReservationAdapter.operationsGuard.runReservationAction(
                ReservationAction.TRANSFER,
                { accountId, networkId },
                () =>
                    ApiClientManager.getInstance().runNetworkOperation(
                        async () => {
                            const api: NodeApiAdapter =
                                NodeApiProvider.getInstance().getApi();
                            const context = "ReservationAdapter.transfer";
                            let gasCost!: bigint;
                            let pendingAmount!: bigint;

                            const signedDeploy: SignedResult =
                                await wallet.signTransfer(
                                    accountId,
                                    transferDetails,
                                    passwordProvider,
                                    async (maxPhloCharge: bigint) => {
                                        gasCost = api.getTransferGasReserve(
                                            maxPhloCharge,
                                        );
                                        pendingAmount =
                                            transferDetails.amount + gasCost;
                                        ensureValid(
                                            validatePositiveAmount(pendingAmount),
                                            { context },
                                        );
                                        await this.ensureSufficientBalance(
                                            account,
                                            pendingAmount,
                                            { context },
                                        );
                                    },
                                );

                            const reservation: ITransactionReservation =
                                TransactionReservationFabric.createTransfer({
                                    kind: "transfer",
                                    deployId: signedDeploy.signature,
                                    networkId,
                                    nativeTokenDecimals,
                                    account,
                                    pendingAmount,
                                    details: transferDetails,
                                    gasCost,
                                    expirationTime:
                                        ReservationAdapter.getReservationExpirationTime(
                                            networkId,
                                        ),
                                });

                            return this.reserveAndSubmit(
                                wallet,
                                signedDeploy,
                                reservation,
                                passwordProvider,
                            );
                        },
                        { networkId },
                    ),
            ),
        );
    }

    public async deploy(
        wallet: Wallet,
        accountId: string,
        details: TDeployDetails,
        passwordProvider?: SecretsProvider,
    ): Promise<IReservedOperationResult> {
        const { operation } = await this.submitDeploy(
            wallet, accountId, details, passwordProvider,
        );
        return operation;
    }

    public async deployValidator(
        wallet: Wallet,
        accountId: string,
        details: TValidatorDeployDetails,
        passwordProvider?: SecretsProvider,
    ): Promise<IValidatorOperationResult> {
        const { phloLimit, phloPrice, shardId, kind } = details;
        if (kind !== "bond" && kind !== "withdraw") {
            throw new Error("Unknown validator operation");
        }
        const stake = kind === "bond" ? details.stake : 0n;
        const manager = ApiClientManager.getInstance();
        ensureValidatorProfile(manager.getCurrentNetwork().config.nodeApiProfile);
        const observer = manager.getObserverClient();
        const term = kind === "bond" ? createRustBondDeploy(stake) : createRustWithdrawDeploy();
        const { operation, reservation } = await this.submitDeploy(
            wallet,
            accountId,
            { term, phloLimit, phloPrice, shardId },
            passwordProvider,
            stake,
        );

        return {
            ...operation,
            getPosResult: createPosResultReader(
                observer,
                () => this.reservationsManager.waitForExecution(reservation),
                this.validatorReads.signal,
            ),
        };
    }

    private async submitDeploy(
        wallet: Wallet,
        accountId: string,
        details: TDeployDetails,
        passwordProvider?: SecretsProvider,
        validatorStake?: bigint,
    ): Promise<{ operation: IReservedOperationResult; reservation: ITransactionReservation }> {
        const networkId: NetworkId =
            ApiClientManager.getInstance().getCurrentNetworkId();

        const nativeTokenDecimals: number =
            ReservationAdapter.getNetworkPrecision(networkId);
        const deployDetails: TDeployDetails = { ...details };

        return wallet.runAccountOperation(accountId, (account: Account) =>
            ReservationAdapter.operationsGuard.runReservationAction(
                ReservationAction.DEPLOY,
                { accountId, networkId },
                () =>
                    ApiClientManager.getInstance().runNetworkOperation(
                        async () => {
                            let gasCost!: bigint;
                            let pendingAmount!: bigint;

                            const signedDeploy: SignedResult =
                                await wallet.signDeploy(
                                    accountId,
                                    deployDetails,
                                    passwordProvider,
                                    async (maxPhloCharge: bigint) => {
                                        gasCost = maxPhloCharge;
                                        pendingAmount = (validatorStake ?? 0n) + gasCost;
                                        if (!isUint256(pendingAmount)) {
                                            throw new Error("Bond stake plus maximum phlo charge exceeds uint256");
                                        }
                                        await this.ensureSufficientBalance(
                                            account,
                                            pendingAmount,
                                            { context: "ReservationAdapter.deploy" },
                                        );
                                    },
                                    validatorStake === undefined ? undefined : DEFAULT_POS_PHLO_LIMIT,
                                );

                            const reservation: ITransactionReservation =
                                TransactionReservationFabric.createDeploy({
                                    kind: "deploy",
                                    deployId: signedDeploy.signature,
                                    networkId,
                                    nativeTokenDecimals,
                                    account,
                                    pendingAmount,
                                    gasCost,
                                    term: deployDetails.term,
                                    expirationTime:
                                        ReservationAdapter.getReservationExpirationTime(
                                            networkId,
                                        ),
                                });

                            const operation = await this.reserveAndSubmit(
                                wallet,
                                signedDeploy,
                                reservation,
                                passwordProvider,
                            );
                            return { operation, reservation };
                        },
                        { networkId },
                    ),
            ),
        );
    }
}
