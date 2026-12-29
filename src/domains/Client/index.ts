import type ReadRateLimiter from "@services/ReadRateLimiter";
import type { IReadOptions, ReadRateLimitKey } from "@services/ReadRateLimiter";
import {
    DEFAULT_AUTO_LOCK_MS,
    RequirePassword,
} from "@config/index";
import {
    INetworkConfig,
    INetworkRecord,
    INetworksState,
    INetworkUpdate,
    NetworkId,
    NetworkName,
    TNetworksConfig,
} from "@domains/Network";
import {
    IStorageFabricOptions,
    storageAccessFabric,
    storageFabric,
} from "@fabrics/storage";
import StorageManager from "@services/StorageManager";
import StorageBootstrap from "@services/StorageBootstrap";
import StorageAccessGuard from "@services/StorageAccessGuard";
import NetworkManager from "@services/NetworkManager";
import ApiClientManager from "@domains/ApiClientManager";
import ApiServiceRegistry from "@domains/ApiServiceRegistry";
import {
    IDeployWatchCallbacks,
    IDeployWatchHandle,
    IClientDeployWatchOptions,
} from "@services/DeployStatusPoller";
import Wallet, { Address } from "@domains/Wallet";
import Account from "@domains/Account";
import { PhloPrice } from "@domains/Deploy";
import { ensureValidBondStake } from "@domains/Deploy/factory/rust";
import ClientLifecycleGuard from "@services/ClientLifecycleGuard";
import { ensureValidatorProfile } from "@services/ValidatorOperation";
import ClosableDomain from "@domains/ClosableDomain";
import SecretsProvider from "@domains/SecretsProvider";
import type { ISignerRecord } from "@domains/Signer";
import ReservationAdapter, {
    IReservedOperationResult,
    IValidatorOperationResult,
    TValidatorDeployDetails,
} from "@domains/ReservationAdapter";
import {
    ITransactionReservation,
    TReservationsByWallet,
    Transaction,
} from "@domains/Transaction";
import MnemonicService, { MnemonicStrength } from "@services/Mnemonic";
import { SignedResult } from "@services/Signer";
import KeysManager from "@services/KeysManager";
import WalletManager from "@services/WalletManager";
import WalletOperationGuardService from "@services/WalletOperationGuard";
import WalletPersistenceService from "@services/WalletPersistence";
import WalletImportService, {
    IKeyfileAccountsImportPlan,
    IKeyfileAccountsImportResult,
    IKeyfileImportPlan,
    IKeyfileImportPreview,
} from "@services/WalletImport";
import ExportKeyfileService, {
    IAccountKeyfile,
    IWalletKeyfile,
} from "@services/ExportKeyfileService";
import { IImportWalletKeyfileOptions } from "@services/ImportKeyfileService";
import {
    fromAtomicAmount,
    isNetworkConnectionChanged,
    isPrivateKeyValid,
    toAtomicAmount,
    toExactAtomicAmount,
} from "@utils/index";
import { Pagination } from "@services/GraphqlParser/queryOptions";
import { ICreatedAccountData } from "@services/AccountManager";
import ReservationAdapterManager from "@services/ReservationAdapterManager";
import InsensitiveCacheStorageManager from "@services/InsensitiveCacheStorageManager";
import InsensitiveCacheStorageSerializer from "@services/InsensitiveCacheStorageSerializer";
import { IInsensitiveCacheRecord } from "@domains/InsensitiveCacheStorageRepository";
import {
    EnsureActive,
    EnsureWithInsensitiveCacheStorage,
    SharedStorageAccess,
    TrackOperation,
} from "@utils/decorators";
import { getNativeAsset } from "@domains/Asset";
import { registerEventDispatcher } from "@fabrics/client/eventDispatcherBridge";
import ClientEventBus, {
    ClientEvent,
    IClientEventSource,
    TClientEventListenerErrorHandler,
} from "@services/ClientEventBus";
import TransactionsHistoryAggregator, {
    ITransactionsHistoryWindow,
} from "@services/TransactionsHistoryAggregator";
import TransactionReservationFabric, {
    TCreateTransactionReservationPayload,
    TTransactionReservationMeta,
} from "@fabrics/transactionReservation";

export type {
    IDeployReservationMeta,
    ITransferReservationMeta,
    TTransactionReservationMeta,
} from "@fabrics/transactionReservation";

export interface ICreateHDWalletPayload {
    mnemonic: string;
    accountName: string;
    index?: number;
}

export interface ICreatePrivateKeyWalletPayload {
    privateKey: Uint8Array;
    accountName: string;
}

export interface ITransferRequest {
    walletId: string;
    accountId: string;
    to: Address;
    amount: bigint;
    shardId?: string;
}

export interface IDeployRequest {
    walletId: string;
    accountId: string;
    term: string;
    phloLimit?: number;
    phloPrice?: PhloPrice;
    shardId?: string;
}

export type IWithdrawValidatorRequest = Omit<IDeployRequest, "term">;
export interface IBondValidatorRequest extends IWithdrawValidatorRequest {
    stake: bigint;
}

export interface ISignDeployRequest {
    walletId: string;
    accountId: string;
    term: string;
    phloLimit?: number;
    phloPrice?: PhloPrice;
    shardId?: string;
}

export type TTransactionReservationRequest = {
    walletId: string;
    accountId: string;
} & TTransactionReservationMeta;

export type THistorySource = "pending" | "executed";

export interface ITransactionsHistoryOptions {
    sources?: THistorySource[];
    pagination?: Pagination;
}

const DEFAULT_HISTORY_SOURCES: THistorySource[] = ["pending", "executed"];

export interface IClientEventDispatcher {
    onWalletsChanged?(wallets: Wallet[]): void | Promise<void>;
    onAccountsChanged?(
        walletId: string,
        accounts: Account[],
    ): void | Promise<void>;
    /** @deprecated Use {@link IClientEventDispatcher.onNetworksChanged} instead. */
    onNetworkChanged?(network: INetworkRecord): void | Promise<void>;
    onNetworksChanged?(networksState: INetworksState): void | Promise<void>;
    onReservationsChanged?(
        reservationsByWallet: TReservationsByWallet,
    ): void | Promise<void>;
    onNetworkBusyChanged?(
        networkId: NetworkId,
        isBusy: boolean,
    ): void | Promise<void>;
    onWalletLocked?(walletId: string): void | Promise<void>;
    // TODO(next-major): Remove together with LegacyFingerprintService.
    onWalletFingerprintUpgraded?(walletId: string): void | Promise<void>;
}

export interface ISessionPolicy {
    autoLockMs?: number;
    requirePassword?: RequirePassword;
}

export interface ICreateClientFlags {
    withInsensitiveCacheStorage?: boolean;
}

export interface ICreateClientOptions {
    networksConfig: TNetworksConfig;
    readRateLimitKey?: ReadRateLimitKey;
    defaultNetwork?: NetworkName;
    storageOptions?: IStorageFabricOptions;
    eventDispatcher?: IClientEventDispatcher;
    onListenerError?: TClientEventListenerErrorHandler;
    flags?: ICreateClientFlags;
    security?: ISessionPolicy;
}

interface IClientOptions {
    walletsMap?: Map<string, Wallet>;
    reservationAdaptersMap?: Map<string, ReservationAdapter>;
    eventDispatcher?: IClientEventDispatcher;
    onListenerError?: TClientEventListenerErrorHandler;
    flags?: ICreateClientFlags;
    security?: ISessionPolicy;
}

export default class Client extends ClosableDomain {
    private static closingRuntime?: Promise<void>;
    private static runtimeUsers = 0;
    private readonly deployWatches = new Set<IDeployWatchHandle>();
    private readonly walletManager: WalletManager;
    private readonly walletOperationsGuard: WalletOperationGuardService =
        WalletOperationGuardService.getInstance();
    private readonly reservationAdapterManager: ReservationAdapterManager;
    private readonly eventBus: ClientEventBus;
    private readonly flags?: ICreateClientFlags;
    private readonly autoLockMs: number;
    private readonly requirePassword: RequirePassword;
    private readonly lifecycleGuard: ClientLifecycleGuard;

    private constructor({
        walletsMap,
        reservationAdaptersMap,
        eventDispatcher,
        onListenerError,
        flags,
        security,
    }: IClientOptions) {
        super();

        this.walletManager = new WalletManager(walletsMap);
        this.eventBus = new ClientEventBus(onListenerError);
        this.reservationAdapterManager = new ReservationAdapterManager({
            reservationAdapters: reservationAdaptersMap,
            onReservationsChanged: () => this.emitReservationsChanged(),
        });
        this.flags = flags;
        // TODO(next-major): Validate the security config in Client.create and
        // throw on a non-positive autoLockMs instead of mapping it to every-signature.
        this.autoLockMs = security?.autoLockMs ?? DEFAULT_AUTO_LOCK_MS;
        this.requirePassword =
            this.autoLockMs > 0
                ? (security?.requirePassword ??
                  RequirePassword.ONCE_PER_SESSION)
                : RequirePassword.EVERY_SIGNATURE;
        this.lifecycleGuard = new ClientLifecycleGuard((wallet: Wallet) =>
            this.discardWallet(wallet),
        );

        if (eventDispatcher) {
            registerEventDispatcher(this.eventBus, eventDispatcher);
        }
    }

    private static async createWithStorage({
        networksConfig,
        defaultNetwork,
        readRateLimitKey,
        storageOptions,
        eventDispatcher,
        onListenerError,
        flags,
        security,
    }: ICreateClientOptions): Promise<Client> {
        await StorageBootstrap.init({
            storageOptions,
            withInsensitiveCacheStorage: flags?.withInsensitiveCacheStorage,
        });

        await NetworkManager.initialize(networksConfig, defaultNetwork, readRateLimitKey);
        ApiServiceRegistry.getInstance();

        return new Client({
            eventDispatcher,
            onListenerError,
            flags,
            security,
        });
    }

    public static async create(options: ICreateClientOptions): Promise<Client> {
        while (Client.closingRuntime) {
            await Client.closingRuntime;
        }

        Client.runtimeUsers++;
        try {
            const storage = storageFabric(options.storageOptions);

            return await StorageAccessGuard.runShared(
                () => Client.createWithStorage(options),
                storageAccessFabric(storage),
            );
        } catch (error) {
            Client.releaseRuntime();
            throw error;
        }
    }

    private shouldHoldSession(): boolean {
        return this.requirePassword !== RequirePassword.EVERY_SIGNATURE;
    }

    private lockAllSessions(): void {
        for (const wallet of this.walletManager.getAll()) {
            wallet.lock();
        }
    }

    private resetRuntimeState(): void {
        this.lifecycleGuard.invalidate();

        this.lockAllSessions();
        this.walletManager.clear();
        this.reservationAdapterManager.clear();
    }

    private async resetAndDrainRuntimeState(): Promise<void> {
        this.resetRuntimeState();

        await this.lifecycleGuard.drain();
    }

    private createPasswordProvider(password: string): SecretsProvider {
        return new SecretsProvider(() => ({ password }));
    }

    private getOpenWallet(
        walletId: string,
        errorMessage: string = `Wallet ${walletId} is not open`,
    ): Wallet {
        const wallet: Wallet | null = this.walletManager.get(walletId);

        if (!wallet) {
            throw new Error(errorMessage);
        }

        return wallet;
    }

    private emitAccountsChanged(walletId: string): void {
        const wallet: Wallet | null = this.walletManager.get(walletId);

        if (!wallet) {
            return;
        }

        this.eventBus.emit(
            ClientEvent.ACCOUNTS_CHANGED,
            walletId,
            wallet.getAccounts(),
        );
    }

    private emitWalletsChanged(): void {
        this.eventBus.emit(
            ClientEvent.WALLETS_CHANGED,
            this.walletManager.getAll(),
        );
    }

    public getWalletManager(): WalletManager {
        return this.walletManager;
    }

    public getEventBus(): IClientEventSource {
        return this.eventBus.getSource();
    }

    @EnsureActive
    @EnsureWithInsensitiveCacheStorage
    public getInsensitiveAccountsData(): Promise<IInsensitiveCacheRecord[]> {
        return InsensitiveCacheStorageManager.getAll();
    }

    @EnsureActive
    public closeAllWallets(): void {
        this.resetRuntimeState();

        this.emitWalletsChanged();
    }

    @EnsureActive
    @SharedStorageAccess
    public async clearPersistence(): Promise<void> {
        await this.lifecycleGuard.runExclusive(async () => {
            await this.resetAndDrainRuntimeState();

            await StorageManager.clear();
            await InsensitiveCacheStorageManager.clear();
        });

        this.emitWalletsChanged();
    }

    private static releaseRuntime(): void {
        Client.runtimeUsers--;
        const manager = ApiClientManager.getInstance();
        if (Client.runtimeUsers || !manager.isReady()) {
            return;
        }

        try {
            StorageManager.close();
            InsensitiveCacheStorageManager.close();
            StorageBootstrap.close();
        } finally {
            manager.close();
        }
    }

    protected async onClose(): Promise<void> {
        let signalClosed!: () => void;
        const closing = new Promise<void>((resolve) => {
            signalClosed = resolve;
        });
        const previous = Client.closingRuntime;
        Client.closingRuntime = closing;
        try {
            this.eventBus.clear();
            for (const watch of this.deployWatches) {
                watch.cancel();
            }
            this.deployWatches.clear();
            await this.resetAndDrainRuntimeState();
        } finally {
            await previous;
            try {
                Client.releaseRuntime();
            } finally {
                if (Client.closingRuntime === closing) {
                    Client.closingRuntime = undefined;
                }
                signalClosed();
            }
        }
    }

    public generateMnemonic(
        strength: MnemonicStrength = MnemonicStrength.TWELVE_WORDS,
    ): string {
        return MnemonicService.generateMnemonic(strength);
    }

    public generatePrivateKey(): Uint8Array {
        return KeysManager.generateKeyPair().privateKey;
    }

    private async cacheInsensitiveAccountsData(
        accounts: Account[],
    ): Promise<void> {
        if (!this.flags?.withInsensitiveCacheStorage) {
            return;
        }

        await Promise.all(
            accounts.map(async (account: Account) => {
                try {
                    await InsensitiveCacheStorageManager.save(
                        InsensitiveCacheStorageSerializer.serialize(account),
                    );
                } catch {
                    InsensitiveCacheStorageManager.reportUpdateFailure();
                }
            }),
        );
    }

    private discardWallet(wallet: Wallet): void {
        const walletId: string = wallet.getId();

        wallet.lock();

        if (this.walletManager.has(walletId)) {
            this.walletManager.remove(walletId);
        }

        if (this.reservationAdapterManager.has(walletId)) {
            this.reservationAdapterManager.remove(walletId);
        }
    }

    @EnsureActive
    @SharedStorageAccess
    public async createHDWallet(
        { mnemonic, accountName, index }: ICreateHDWalletPayload,
        password: string,
    ): Promise<Wallet> {
        const normalizedMnemonic: string =
            MnemonicService.normalizeMnemonic(mnemonic);

        if (!MnemonicService.isMnemonicValid(normalizedMnemonic)) {
            throw new Error(
                "Client.createHDWallet: recovery mnemonic is invalid",
            );
        }

        const secretProvider: SecretsProvider = new SecretsProvider(() => ({
            password,
            secret: { seed: normalizedMnemonic },
        }));

        const wallet: Wallet = await this.lifecycleGuard.runWalletPublication(
            () =>
                this.walletManager.createHD(
                    { accountName, index },
                    secretProvider,
                ),
            (createdWallet: Wallet) =>
                this.reservationAdapterManager.create(
                    createdWallet,
                    secretProvider,
                ),
        );

        this.emitWalletsChanged();

        await this.cacheInsensitiveAccountsData(wallet.getAccounts());

        return wallet;
    }

    @EnsureActive
    @SharedStorageAccess
    public async createPrivateKeyWallet(
        { privateKey, accountName }: ICreatePrivateKeyWalletPayload,
        password: string,
    ): Promise<Wallet> {
        if (!isPrivateKeyValid(privateKey)) {
            throw new Error(
                "Client.createPrivateKeyWallet: private key is invalid",
            );
        }

        const secretProvider: SecretsProvider = new SecretsProvider(() => ({
            password,
            secret: { privateKey },
        }));

        const wallet: Wallet = await this.lifecycleGuard.runWalletPublication(
            () =>
                this.walletManager.createPrivateKey(
                    accountName,
                    secretProvider,
                ),
            (createdWallet: Wallet) =>
                this.reservationAdapterManager.create(
                    createdWallet,
                    secretProvider,
                ),
        );

        this.emitWalletsChanged();

        await this.cacheInsensitiveAccountsData(wallet.getAccounts());

        return wallet;
    }

    @EnsureActive
    @SharedStorageAccess
    public async removeWallet(walletId: string): Promise<Wallet> {
        const wallet: Wallet | null = this.walletManager.get(walletId);

        if (wallet) {
            this.walletOperationsGuard.ensureWalletMutationAllowed(
                wallet.getSigner().getId(),
            );
        }

        const removedWallet: Wallet = await this.lifecycleGuard.runExclusive(
            async () => {
                if (!wallet) {
                    throw new Error("ItemManager.remove: not found item by id");
                }

                return this.walletOperationsGuard.runWalletRemoval(
                    wallet,
                    async () => {
                        const detachedWallet: Wallet =
                            this.walletManager.remove(walletId);

                        detachedWallet.lock();
                        this.reservationAdapterManager.remove(walletId);

                        await this.lifecycleGuard.drain();

                        await this.walletManager.deletePersisted(
                            detachedWallet,
                        );

                        return detachedWallet;
                    },
                );
            },
        );

        if (this.flags?.withInsensitiveCacheStorage) {
            await InsensitiveCacheStorageManager.deleteAll(
                Array.from(removedWallet.getAccountsMap().keys()),
            ).catch(InsensitiveCacheStorageManager.reportUpdateFailure);
        }

        this.emitWalletsChanged();

        return removedWallet;
    }

    private async holdSession(
        wallet: Wallet,
        passwordProvider: SecretsProvider,
    ): Promise<void> {
        await wallet.unlock(passwordProvider, {
            autoLockMs: this.autoLockMs,
            onAutoLock: () =>
                this.eventBus.emit(ClientEvent.WALLET_LOCKED, wallet.getId()),
        });
    }

    private async ensureSession(
        wallet: Wallet,
        passwordProvider?: SecretsProvider,
    ): Promise<void> {
        if (
            !passwordProvider ||
            !this.shouldHoldSession() ||
            wallet.isUnlocked()
        ) {
            return;
        }

        await this.holdSession(wallet, passwordProvider);
    }

    @EnsureActive
    @SharedStorageAccess
    public async openWallet(
        signerId: string,
        password: string,
    ): Promise<Wallet> {
        const passwordProvider: SecretsProvider =
            this.createPasswordProvider(password);

        // TODO(next-major): Remove together with LegacyFingerprintService.
        let storedFingerprint: string | undefined;

        const wallet: Wallet = await this.lifecycleGuard.runWalletPublication(
            async () => {
                const signerRecord: ISignerRecord =
                    await StorageManager.getSigner(signerId);

                storedFingerprint = signerRecord.fingerprint;

                if (
                    this.walletManager.hasByFilter(
                        (openWallet: Wallet) =>
                            openWallet.getSigner().getId() === signerId,
                    )
                ) {
                    throw new Error(
                        "Client.openWallet: This wallet already open",
                    );
                }

                return this.walletManager.open(signerId, passwordProvider);
            },
            async (openedWallet: Wallet) => {
                if (this.shouldHoldSession()) {
                    await this.holdSession(openedWallet, passwordProvider);
                }

                await this.reservationAdapterManager.create(
                    openedWallet,
                    passwordProvider,
                );
            },
        );

        this.emitWalletsChanged();

        if (wallet.getSigner().getFingerprint() !== storedFingerprint) {
            this.eventBus.emit(
                ClientEvent.WALLET_FINGERPRINT_UPGRADED,
                wallet.getId(),
            );
        }

        return wallet;
    }

    @EnsureActive
    public closeWallet(walletId: string): void {
        this.walletManager.close(walletId);
        this.reservationAdapterManager.remove(walletId);

        this.emitWalletsChanged();
    }

    public isWalletOpen(walletId: string): boolean {
        return this.walletManager.has(walletId);
    }

    @EnsureActive
    public async unlockWallet(
        walletId: string,
        password: string,
    ): Promise<void> {
        const wallet: Wallet = this.getOpenWallet(walletId);

        if (!this.shouldHoldSession()) {
            throw new Error(
                "Client.unlockWallet: Session policy requires a password for every signature",
            );
        }

        await this.holdSession(wallet, this.createPasswordProvider(password));
    }

    @EnsureActive
    public lockWallet(walletId: string): void {
        const wallet: Wallet = this.getOpenWallet(walletId);

        wallet.lock();

        this.eventBus.emit(ClientEvent.WALLET_LOCKED, walletId);
    }

    public isWalletUnlocked(walletId: string): boolean {
        return this.walletManager.get(walletId)?.isUnlocked() ?? false;
    }

    @EnsureActive
    @SharedStorageAccess
    public async deriveAccount(
        walletId: string,
        accountName: string,
        password: string,
    ): Promise<ICreatedAccountData> {
        const wallet: Wallet = this.getOpenWallet(
            walletId,
            "WalletManager.deriveAccount: unknown wallet id",
        );
        const passwordProvider: SecretsProvider =
            this.createPasswordProvider(password);

        const createdAccountData: ICreatedAccountData =
            await this.lifecycleGuard.runAccountsUpdate(
                wallet.getSigner().getId(),
                async (isCurrent) => {
                    const created: ICreatedAccountData =
                        await this.walletManager.deriveAccount(
                            walletId,
                            accountName,
                            passwordProvider,
                        );

                    if (isCurrent()) {
                        await this.cacheInsensitiveAccountsData([
                            created.account,
                        ]);
                    }

                    return created;
                },
            );

        this.emitAccountsChanged(walletId);

        return createdAccountData;
    }

    /** @deprecated Use {@link Client.hideAccount} instead. */
    @EnsureActive
    @SharedStorageAccess
    public async removeAccount(
        walletId: string,
        accountId: string,
    ): Promise<Account> {
        const wallet: Wallet = this.getOpenWallet(
            walletId,
            "WalletManager.removeAccount: unknown wallet id",
        );

        const removedAccount: Account = await this.lifecycleGuard.runAccountsUpdate(
            wallet.getSigner().getId(),
            async (isCurrent) => {
                const removed: Account =
                    await this.walletManager.removeAccount(walletId, accountId);

                if (isCurrent() && this.flags?.withInsensitiveCacheStorage) {
                    await InsensitiveCacheStorageManager.delete(
                        removed.getId(),
                    ).catch(
                        InsensitiveCacheStorageManager.reportUpdateFailure,
                    );
                }

                return removed;
            },
        );

        this.emitAccountsChanged(walletId);

        return removedAccount;
    }

    private async updateAccountVisibilityCache(
        account: Account,
        hidden: boolean,
    ): Promise<void> {
        if (hidden) {
            await InsensitiveCacheStorageManager.delete(account.getId());

            return;
        }

        await InsensitiveCacheStorageManager.save(
            InsensitiveCacheStorageSerializer.serialize(account),
        );
    }

    private async updateAccountVisibility(
        walletId: string,
        accountId: string,
        hidden: boolean,
    ): Promise<Account> {
        const wallet: Wallet = this.getOpenWallet(walletId);

        const account: Account = await this.lifecycleGuard.runAccountsUpdate(
            wallet.getSigner().getId(),
            async (isCurrent) => {
                const updatedAccount: Account = hidden
                    ? await this.walletManager.hideAccount(walletId, accountId)
                    : await this.walletManager.unhideAccount(
                          walletId,
                          accountId,
                      );

                if (
                    !isCurrent() ||
                    !this.flags?.withInsensitiveCacheStorage
                ) {
                    return updatedAccount;
                }

                try {
                    await this.updateAccountVisibilityCache(
                        updatedAccount,
                        hidden,
                    );
                } catch (error: unknown) {
                    if (this.walletManager.get(walletId) === wallet) {
                        this.emitAccountsChanged(walletId);
                    }

                    throw error;
                }

                return updatedAccount;
            },
        );

        this.emitAccountsChanged(walletId);

        return account;
    }

    @EnsureActive
    @SharedStorageAccess
    public async hideAccount(
        walletId: string,
        accountId: string,
    ): Promise<Account> {
        return this.updateAccountVisibility(walletId, accountId, true);
    }

    @EnsureActive
    @SharedStorageAccess
    public async unhideAccount(
        walletId: string,
        accountId: string,
    ): Promise<Account> {
        return this.updateAccountVisibility(walletId, accountId, false);
    }

    @EnsureActive
    @SharedStorageAccess
    public async renameAccount(
        walletId: string,
        accountId: string,
        name: string,
    ): Promise<void> {
        const wallet: Wallet = this.getOpenWallet(
            walletId,
            "WalletManager.renameAccount: unknown wallet id",
        );

        await this.lifecycleGuard.runAccountsUpdate(
            wallet.getSigner().getId(),
            () => this.walletManager.renameAccount(walletId, accountId, name),
        );

        this.emitAccountsChanged(walletId);
    }

    @EnsureActive
    public getExportedAccountData(
        walletId: string,
        accountId: string,
    ): IAccountKeyfile {
        const exportedAccount: Account = this.walletManager.getAccount(
            walletId,
            accountId,
        );

        return ExportKeyfileService.exportAccountKeyfile(exportedAccount);
    }

    @EnsureActive
    public async exportWalletKeyfile(
        walletId: string,
        password: string,
    ): Promise<IWalletKeyfile> {
        const targetWallet: Wallet | null = this.walletManager.get(walletId);

        if (!targetWallet) {
            this.walletOperationsGuard.ensureWalletNotBeingRemoved(walletId);

            throw new Error("Client.exportWalletKeyfile: unknown wallet id");
        }

        return ExportKeyfileService.exportWalletKeyfile(
            targetWallet,
            this.createPasswordProvider(password),
        );
    }

    @EnsureActive
    public async previewWalletKeyfileImport(
        source: unknown,
        password: string,
    ): Promise<IKeyfileImportPreview> {
        const preview: Omit<IKeyfileImportPreview, "isExistingWalletOpen"> =
            await WalletImportService.previewKeyfileImport(
                source,
                this.createPasswordProvider(password),
            );

        return {
            ...preview,
            isExistingWalletOpen: Boolean(
                preview.existingSignerId &&
                this.walletManager.getBySignerId(preview.existingSignerId),
            ),
        };
    }

    @EnsureActive
    @SharedStorageAccess
    public async importWalletKeyfile(
        source: unknown,
        password: string,
        options?: IImportWalletKeyfileOptions,
    ): Promise<Wallet> {
        const passwordProvider: SecretsProvider =
            this.createPasswordProvider(password);

        const { payload }: IKeyfileImportPlan =
            await WalletImportService.prepareKeyfileImport(
                source,
                passwordProvider,
                options,
            );

        const wallet: Wallet = await this.lifecycleGuard.runWalletPublication(
            () => this.walletManager.importKeyfile(payload, passwordProvider),
            (importedWallet: Wallet) =>
                this.reservationAdapterManager.create(
                    importedWallet,
                    passwordProvider,
                ),
        );

        this.emitWalletsChanged();
        await this.cacheInsensitiveAccountsData(wallet.getAccounts());

        return wallet;
    }

    @EnsureActive
    @SharedStorageAccess
    public async importKeyfileAccounts(
        source: unknown,
        password: string,
        options?: IImportWalletKeyfileOptions,
    ): Promise<IKeyfileAccountsImportResult> {
        const {
            payload,
            secretProvider,
            signerId,
        }: IKeyfileAccountsImportPlan =
            await WalletImportService.prepareKeyfileAccountsImport(
                source,
                this.createPasswordProvider(password),
                options,
            );

        const { accounts, wallet } = await this.lifecycleGuard.runAccountsUpdate(
            signerId,
            async (isCurrent) => {
                await StorageManager.getSigner(signerId);

                const imported: Account[] =
                    await WalletPersistenceService.createAccounts(
                        signerId,
                        payload.accounts,
                        secretProvider,
                        () => this.walletManager.getBySignerId(signerId),
                    );
                const wallet: Wallet | null =
                    this.walletManager.getBySignerId(signerId);

                if (isCurrent()) {
                    await this.cacheInsensitiveAccountsData(
                        imported.filter(
                            (account: Account) => !account.isHidden(),
                        ),
                    );
                }

                return { accounts: imported, wallet };
            },
        );

        if (wallet && this.walletManager.get(wallet.getId()) === wallet) {
            this.emitAccountsChanged(wallet.getId());
            this.emitWalletsChanged();
        }

        return {
            signerId,
            importedAccountIds: accounts.map((account: Account) =>
                account.getId(),
            ),
        };
    }

    // TODO(Issue #173): Restore once the transactions export contract is resolved.
    // The export must cover the full history with a row limit instead of the raw indexer call below.
    // @EnsureActive
    // public async getExportedTransactionsData(
    //     walletId: string,
    //     accountId: string,
    //     format: ExportFormat = ExportFormat.JSON,
    //     networkId?: string,
    // ): Promise<string> {
    //     const currentAccount: Account = this.walletManager.getAccount(
    //         walletId,
    //         accountId,
    //     );
    //
    //     const transactions: Transaction[] =
    //         await currentAccount.getTransactionsHistory(networkId);
    //
    //     return ExportKeyfileService.exportTransactions(transactions, format);
    // }

    public getCurrentNetworkId(): NetworkId {
        return ApiClientManager.getInstance().getCurrentNetworkId();
    }

    public getCurrentNetwork(): INetworkRecord {
        return ApiClientManager.getInstance().getCurrentNetwork();
    }

    @EnsureActive
    public setNetwork(networkId: NetworkId): void {
        const apiClientManager = ApiClientManager.getInstance();

        apiClientManager.switchNetwork(networkId);

        this.eventBus.emit(
            ClientEvent.NETWORK_CHANGED,
            apiClientManager.getCurrentNetwork(),
        );

        this.emitNetworksChanged();

        this.emitReservationsChanged();
    }

    @EnsureActive
    public async getBalance(
        address: Address,
        options?: IReadOptions,
    ): Promise<bigint> {
        const balance =
            await ApiServiceRegistry.getInstance().assets.getNativeBalance(
                address,
                options,
            );

        return balance.amount;
    }

    @EnsureActive
    public async getAvailableBalance(
        walletId: string,
        accountId: string,
        options?: IReadOptions,
    ): Promise<bigint> {
        const account: Account = this.getAccount(walletId, accountId);

        const reservationAdapter: ReservationAdapter | null =
            this.reservationAdapterManager.get(walletId);

        if (!reservationAdapter) {
            throw new Error(
                "Client.getAvailableBalance: Not found reservation adapter",
            );
        }

        const balance = await reservationAdapter.getBalance(account, options);

        return balance.amount;
    }

    @EnsureActive
    public async getReservations(
        walletId: string,
    ): Promise<ITransactionReservation[]> {
        const reservationAdapter: ReservationAdapter | null =
            this.reservationAdapterManager.get(walletId);

        if (!reservationAdapter) {
            throw new Error(
                "Client.getReservations: Not found reservation adapter",
            );
        }

        return reservationAdapter.getReservations();
    }

    @EnsureActive
    @TrackOperation
    @SharedStorageAccess
    public addTransactionReservation(
        request: TTransactionReservationRequest,
        password?: string,
        { deferMonitoring = false }: { deferMonitoring?: boolean } = {},
    ): Promise<ITransactionReservation> {
        return ApiClientManager.getInstance().runNetworkOperation(
            async () => {
                const wallet: Wallet = this.getOpenWallet(request.walletId);
                const account: Account = wallet.getAccount(request.accountId);

                const reservationAdapter: ReservationAdapter | null =
                    this.reservationAdapterManager.get(request.walletId);

                if (!reservationAdapter) {
                    throw new Error(
                        "Client.addTransactionReservation: Not found reservation adapter",
                    );
                }

                const passwordProvider: SecretsProvider | undefined =
                    password !== undefined
                        ? this.createPasswordProvider(password)
                        : undefined;

                await this.ensureSession(wallet, passwordProvider);

                const payload: TCreateTransactionReservationPayload =
                    TransactionReservationFabric.toCreatePayload(
                        request,
                        account,
                        ApiClientManager.getInstance().getCurrentNetworkId(),
                        this.getCurrentNetwork().config.nativeTokenDecimals,
                    );

                const reservation: ITransactionReservation =
                    await reservationAdapter.add(
                        wallet,
                        payload,
                        passwordProvider,
                        deferMonitoring,
                    );

                return reservation;
            },
            { onBusyChanged: this.emitNetworkBusyChanged.bind(this) },
        );
    }

    /** Start observing an external reservation after its first submission attempt. */
    @EnsureActive
    public startReservationMonitoring(walletId: string, reservationId: string): void {
        this.reservationAdapterManager.get(walletId)?.startMonitoring(reservationId);
    }

    @EnsureActive
    @TrackOperation
    @SharedStorageAccess
    public updateTransactionReservation(
        reservationId: ITransactionReservation["id"],
        request: TTransactionReservationRequest,
        password?: string,
    ): Promise<ITransactionReservation> {
        return ApiClientManager.getInstance().runNetworkOperation(
            async () => {
                const wallet: Wallet = this.getOpenWallet(request.walletId);
                const account: Account = wallet.getAccount(request.accountId);

                const reservationAdapter: ReservationAdapter | null =
                    this.reservationAdapterManager.get(request.walletId);

                if (!reservationAdapter) {
                    throw new Error(
                        "Client.updateTransactionReservation: Not found reservation adapter",
                    );
                }

                const passwordProvider: SecretsProvider | undefined =
                    password !== undefined
                        ? this.createPasswordProvider(password)
                        : undefined;

                await this.ensureSession(wallet, passwordProvider);

                const payload: TCreateTransactionReservationPayload =
                    TransactionReservationFabric.toCreatePayload(
                        request,
                        account,
                        ApiClientManager.getInstance().getCurrentNetworkId(),
                        this.getCurrentNetwork().config.nativeTokenDecimals,
                    );

                const reservation: ITransactionReservation =
                    await reservationAdapter.update(
                        wallet,
                        reservationId,
                        payload,
                        passwordProvider,
                    );

                return reservation;
            },
            { onBusyChanged: this.emitNetworkBusyChanged.bind(this) },
        );
    }

    @EnsureActive
    @TrackOperation
    @SharedStorageAccess
    public removeTransactionReservation(
        walletId: string,
        reservationId: ITransactionReservation["id"],
    ): Promise<ITransactionReservation> {
        const reservationAdapter: ReservationAdapter | null =
            this.reservationAdapterManager.get(walletId);

        if (!reservationAdapter) {
            throw new Error(
                "Client.removeTransactionReservation: Not found reservation adapter",
            );
        }

        const { networkId }: ITransactionReservation =
            reservationAdapter.getReservation(reservationId);

        return ApiClientManager.getInstance().runNetworkOperation(
            () => reservationAdapter.remove(reservationId),
            {
                onBusyChanged: this.emitNetworkBusyChanged.bind(this),
                networkId,
            },
        );
    }

    @EnsureActive
    public async getTransactionsHistory(
        walletId: string,
        accountId: string,
        options?: ITransactionsHistoryOptions,
    ): Promise<Transaction[]> {
        const account: Account = this.getAccount(walletId, accountId);

        const { sources = DEFAULT_HISTORY_SOURCES, pagination } = options ?? {};

        const pendingTransactions: Transaction[] = sources.includes("pending")
            ? this.reservationAdapterManager.getPendingTransactions(
                  walletId,
                  account,
              )
            : [];

        const networkId: NetworkId =
            ApiClientManager.getInstance().getCurrentNetworkId();

        if (!sources.includes("executed")) {
            return TransactionsHistoryAggregator.paginatePendingTransactions(
                pendingTransactions,
                networkId,
                pagination,
            );
        }

        if (!pendingTransactions.length) {
            return account.getTransactionsHistory(networkId, pagination);
        }

        const historyWindow: ITransactionsHistoryWindow =
            TransactionsHistoryAggregator.createHistoryWindow(
                pendingTransactions,
                networkId,
                pagination,
            );

        const executedTransactions: Transaction[] =
            await account.getTransactionsHistory(
                networkId,
                historyWindow.executedPagination,
            );

        return TransactionsHistoryAggregator.mergeHistoryPage(
            historyWindow,
            executedTransactions,
        );
    }

    @EnsureActive
    @TrackOperation
    @SharedStorageAccess
    public transfer(
        { walletId, accountId, to, amount, shardId }: ITransferRequest,
        password?: string,
    ): Promise<IReservedOperationResult> {
        return ApiClientManager.getInstance().runNetworkOperation(
            async () => {
                const wallet: Wallet = this.getOpenWallet(walletId);

                const passwordProvider: SecretsProvider | undefined =
                    password !== undefined
                        ? this.createPasswordProvider(password)
                        : undefined;

                await this.ensureSession(wallet, passwordProvider);

                const reservationAdapter: ReservationAdapter | null =
                    this.reservationAdapterManager.get(walletId);

                if (!reservationAdapter) {
                    throw new Error(
                        "Client.transfer: Not found reservation adapter",
                    );
                }

                return reservationAdapter.transfer(
                    wallet,
                    accountId,
                    {
                        to,
                        amount,
                        asset: getNativeAsset(this.getCurrentNetwork().config),
                        shardId,
                    },
                    passwordProvider,
                );
            },
            { onBusyChanged: this.emitNetworkBusyChanged.bind(this) },
        );
    }

    private async withDeploySession<T extends IReservedOperationResult>(
        method: "deploy" | "bondValidator" | "withdrawValidator",
        walletId: string,
        password: string | undefined,
        submit: (adapter: ReservationAdapter, wallet: Wallet, provider?: SecretsProvider) => Promise<T>,
    ): Promise<T> {
        const wallet = this.getOpenWallet(walletId);
        const provider = password !== undefined ? this.createPasswordProvider(password) : undefined;
        await this.ensureSession(wallet, provider);

        const adapter = this.reservationAdapterManager.get(walletId);
        if (!adapter) {
            throw new Error(`Client.${method}: Not found reservation adapter`);
        }

        return submit(adapter, wallet, provider);
    }

    @EnsureActive
    @TrackOperation
    public deploy(
        { walletId, accountId, term, phloLimit, phloPrice, shardId }: IDeployRequest,
        password?: string,
    ): Promise<IReservedOperationResult> {
        const manager = ApiClientManager.getInstance();
        const session = manager.getNetworkSession();
        return StorageAccessGuard.runShared(async () => {
            if (manager.getNetworkSession() !== session) {
                throw new Error("Client.deploy: Network changed while waiting for storage access");
            }
            return manager.runNetworkOperation(
                () => this.withDeploySession("deploy", walletId, password, (adapter, wallet, provider) =>
                    adapter.deploy(wallet, accountId, { term, phloLimit, phloPrice, shardId }, provider),
                ),
                { onBusyChanged: this.emitNetworkBusyChanged.bind(this) },
            );
        });
    }

    @EnsureActive
    @TrackOperation
    private runValidatorDeploy(
        walletId: string,
        accountId: string,
        details: TValidatorDeployDetails,
        password?: string,
    ): Promise<IValidatorOperationResult> {
        return ApiClientManager.getInstance().runNetworkOperation(
            () => StorageAccessGuard.runShared(async () => {
                ensureValidatorProfile(this.getCurrentNetwork().config.nodeApiProfile);
                if (details.kind === "bond") {
                    ensureValidBondStake(details.stake);
                }
                return this.withDeploySession(
                    details.kind === "bond" ? "bondValidator" : "withdrawValidator",
                    walletId,
                    password,
                    (adapter, wallet, provider) => adapter.deployValidator(wallet, accountId, details, provider),
                );
            }),
            { onBusyChanged: this.emitNetworkBusyChanged.bind(this) },
        );
    }

    public bondValidator(
        { walletId, accountId, stake, phloLimit, phloPrice, shardId }: IBondValidatorRequest,
        password?: string,
    ): Promise<IValidatorOperationResult> {
        return this.runValidatorDeploy(
            walletId, accountId, { kind: "bond", stake, phloLimit, phloPrice, shardId }, password,
        );
    }

    public withdrawValidator(
        { walletId, accountId, phloLimit, phloPrice, shardId }: IWithdrawValidatorRequest,
        password?: string,
    ): Promise<IValidatorOperationResult> {
        return this.runValidatorDeploy(
            walletId, accountId, { kind: "withdraw", phloLimit, phloPrice, shardId }, password,
        );
    }

    @EnsureActive
    @TrackOperation
    public signDeploy(
        {
            walletId,
            accountId,
            term,
            phloLimit,
            phloPrice,
            shardId,
        }: ISignDeployRequest,
        password?: string,
    ): Promise<SignedResult> {
        return ApiClientManager.getInstance().runNetworkOperation(
            async () => {
                const wallet: Wallet = this.getOpenWallet(walletId);

                const passwordProvider: SecretsProvider | undefined =
                    password !== undefined
                        ? this.createPasswordProvider(password)
                        : undefined;

                await this.ensureSession(wallet, passwordProvider);

                return wallet.signDeploy(
                    accountId,
                    { term, phloLimit, phloPrice, shardId },
                    passwordProvider,
                );
            },
            { onBusyChanged: this.emitNetworkBusyChanged.bind(this) },
        );
    }

    @EnsureActive
    public exploreDeploy(rholang: string, options?: IReadOptions): Promise<unknown> {
        return ApiServiceRegistry.getInstance().deploy.exploreDeployData(
            rholang,
            options,
        );
    }

    @EnsureActive
    public watchDeploy(
        deployId: string,
        callbacks?: IDeployWatchCallbacks,
        options?: IClientDeployWatchOptions,
    ): IDeployWatchHandle {
        const manager = ApiClientManager.getInstance();
        const handle = manager.watchDeploy(
            manager.createNetworkContext(options?.networkId),
            deployId,
            callbacks,
            options,
        );

        if (!this.isActive()) {
            handle.cancel();
            return handle;
        }

        this.deployWatches.add(handle);
        const detach = () => this.deployWatches.delete(handle);
        void handle.done.then(detach, detach);

        return {
            done: handle.done,
            cancel: () => {
                detach();
                handle.cancel();
            },
        };
    }

    @EnsureActive
    public getReadRateLimiter(): ReadRateLimiter {
        return ApiClientManager.getInstance().readRateLimiter;
    }

    public toDisplayAmount(atomicAmount: bigint): string {
        return fromAtomicAmount(
            atomicAmount,
            this.getCurrentNetwork().config.nativeTokenDecimals,
        );
    }

    /** @deprecated Use {@link Client.toExactAtomicAmount} instead. */
    public toAtomicAmount(amount: number | string): bigint {
        return toAtomicAmount(
            amount,
            this.getCurrentNetwork().config.nativeTokenDecimals,
        );
    }

    public toExactAtomicAmount(amount: string): bigint {
        return toExactAtomicAmount(
            amount,
            this.getCurrentNetwork().config.nativeTokenDecimals,
        );
    }

    public getTransferGasReserve(): bigint {
        return ReservationAdapter.getTransferGasReserve();
    }

    @EnsureActive
    public getMinPhloPrice(): Promise<bigint> {
        return ApiClientManager.getInstance()
            .getNetworkSession()
            .getMinPhloPrice();
    }

    @EnsureActive
    public getMaxPhloLimit(): Promise<bigint | null> {
        return ApiClientManager.getInstance()
            .getNetworkSession()
            .getMaxPhloLimit();
    }

    public getAccount(
        walletId: Wallet["id"],
        accountId: Account["id"],
    ): Account {
        return this.getOpenWallet(walletId).getAccount(accountId);
    }

    public getHiddenAccounts(walletId: Wallet["id"]): Account[] {
        return this.getOpenWallet(walletId).getHiddenAccounts();
    }

    public getNetworks(): INetworkRecord[] {
        return ApiClientManager.getInstance().getNetworks();
    }

    public getNetworksState(): INetworksState {
        return ApiClientManager.getInstance().getNetworksState();
    }

    public getNetwork(id: NetworkId): INetworkRecord {
        return ApiClientManager.getInstance().getNetwork(id);
    }

    public isNetworkBusy(networkId?: NetworkId): boolean {
        const apiClientManager: ApiClientManager =
            ApiClientManager.getInstance();

        return apiClientManager.isNetworkBusy(
            networkId ?? apiClientManager.getCurrentNetworkId(),
        );
    }

    @EnsureActive
    @SharedStorageAccess
    public async addNetwork(
        name: NetworkName,
        config: INetworkConfig,
    ): Promise<INetworkRecord> {
        const record: INetworkRecord = await NetworkManager.addNetwork(
            name,
            config,
        );

        this.emitNetworksChanged();

        return record;
    }

    public hasNetworkReservations(networkId?: NetworkId): boolean {
        return this.reservationAdapterManager.hasNetworkReservations(
            networkId ?? ApiClientManager.getInstance().getCurrentNetworkId(),
        );
    }

    @EnsureActive
    @SharedStorageAccess
    public async updateNetwork(
        id: NetworkId,
        update: INetworkUpdate,
    ): Promise<void> {
        return this.reservationAdapterManager.runExclusiveNetworkAction(
            id,
            async () => {
                const isConnectionChanged: boolean = isNetworkConnectionChanged(
                    ApiClientManager.getInstance().getNetwork(id).config,
                    update.config,
                );

                await NetworkManager.updateNetwork(id, update);

                this.emitNetworksChanged();

                if (!isConnectionChanged) {
                    return;
                }

                await this.reservationAdapterManager.removeNetworkReservations(
                    id,
                );
            },
        );
    }

    private removeNetworkInternal(id: NetworkId): Promise<INetworkRecord> {
        return this.reservationAdapterManager.runExclusiveNetworkAction(
            id,
            async () => {
                const removed: INetworkRecord =
                    await NetworkManager.removeNetwork(id);

                this.emitNetworksChanged();

                await this.reservationAdapterManager.removeNetworkReservations(
                    id,
                );

                return removed;
            },
        );
    }

    // TODO(next-major): Remove this wrapper and rename removeNetworkWithResult to removeNetwork.
    /** @deprecated Use {@link Client.removeNetworkWithResult} instead. */
    @EnsureActive
    @SharedStorageAccess
    public async removeNetwork(id: NetworkId): Promise<void> {
        await this.removeNetworkInternal(id);
    }

    @EnsureActive
    @SharedStorageAccess
    public async removeNetworkWithResult(
        id: NetworkId,
    ): Promise<INetworkRecord> {
        return this.removeNetworkInternal(id);
    }

    private emitReservationsChanged(): void {
        this.eventBus.emit(
            ClientEvent.RESERVATIONS_CHANGED,
            this.reservationAdapterManager.getReservationsByWallet(),
        );
    }

    private emitNetworksChanged(): void {
        this.eventBus.emit(
            ClientEvent.NETWORKS_CHANGED,
            ApiClientManager.getInstance().getNetworksState(),
        );
    }

    private emitNetworkBusyChanged(
        networkId: NetworkId,
        isBusy: boolean,
    ): void {
        this.eventBus.emit(ClientEvent.NETWORK_BUSY_CHANGED, networkId, isBusy);
    }
}
