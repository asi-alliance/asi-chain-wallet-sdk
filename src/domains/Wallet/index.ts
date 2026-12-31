import Signer, { ISignerRecord, WalletTypes } from "@domains/Signer";
import { ISigningSessionOptions } from "@domains/SigningSession";
import Account, {
    IAccountRecord,
    TCreateAccountPayload,
    TEditableAccountOptions,
    TImportAccountPayload,
} from "@domains/Account";
import {
    createImportedSigner,
    createSigner,
    restoreSigner,
} from "@fabrics/signer";
import { generateRandomId } from "@utils/index";
import SecretsProvider, {
    IHDSecret,
    IPrivateKeyCredentials,
    TDecryptedSecret,
} from "@domains/SecretsProvider";
import KeysManager from "@services/KeysManager";
import Bip44Path from "@domains/Bip44Path";
import AccountManager, { ICreatedAccountData } from "@services/AccountManager";
import AccountOperationsGuardService from "@services/AccountOperationsGuard";
import WalletOperationGuardService from "@services/WalletOperationGuard";
import {
    EnsureAccountIsIdle,
    EnsureAccountVisibilityIsIdle,
    EnsureWalletDerivationIsIdle,
    EnsureWalletMutationAllowed,
    OnlyHDWallet,
} from "@utils/decorators";
import {
    ITransferDetails,
    TBeforeDeploySigning,
    TDeployDetails,
} from "@services/TransactionService";
import { SignedResult } from "@services/Signer";
import ApiServiceRegistry from "@domains/ApiServiceRegistry";
import ApiClientManager from "@domains/ApiClientManager";
import CryptoService, { EncryptedData } from "@services/Crypto";
import KeyFingerprintService from "@services/KeyFingerprint";
import KeyDerivationService from "@services/KeyDerivation";
import {
    AccountHideRejectedError,
    AccountHideRejectionReason,
    HDWalletOnlyOperationError,
    InvalidKeyfileError,
    LastAccountRemovalError,
    UnknownAccountError,
} from "@domains/CustomError";
import ImportKeyfileService from "@services/ImportKeyfileService";
import AccountsService from "@services/Accounts";
import {
    isPrivateKeySecretData,
    isValidNextDerivationIndex,
} from "@utils/guards";

type AddressBrand = { readonly __brand: unique symbol };
export type Address = `1111${string & AddressBrand}`;

export interface IWalletOptions {
    id?: string;
    type: WalletTypes;
    signer: Signer;
    accounts: Map<string, Account>;
    rootIndex?: number;
    nextDerivationIndex?: number;
}

export type TCreateHDPathWalletOptions =
    | {
          customHDPath: Bip44Path;
      }
    | {
          index: number;
      };

export interface ICreateHDWalletOptions {
    pathOptions: TCreateHDPathWalletOptions;
    accountOptions: TCreateAccountPayload;
}

export interface IRestoreWalletPayload {
    signerRecord: ISignerRecord;
    accountRecords: IAccountRecord[];
}

export interface IImportKeyfileWalletPayload {
    walletType: WalletTypes;
    encryptedSecret: EncryptedData;
    accounts: TImportAccountPayload[];
    nextDerivationIndex?: number;
}

export interface IAccountDerivationPersistence {
    nextDerivationIndex: number;
    reserveNextDerivationIndex: (nextDerivationIndex: number) => Promise<void>;
    saveAccount: (created: ICreatedAccountData) => Promise<void>;
}

export default class Wallet {
    private readonly id: string;
    private readonly type: WalletTypes;
    private readonly signer: Signer;
    private readonly accountManager: AccountManager;
    private readonly rootIndex: number | null;
    private nextDerivationIndex: number | null;
    private readonly accountOperationsGuard: AccountOperationsGuardService =
        AccountOperationsGuardService.getInstance();
    private readonly walletOperationsGuard: WalletOperationGuardService =
        WalletOperationGuardService.getInstance();

    private resolveNextDerivationIndex(
        accounts: Account[],
        nextDerivationIndex?: number,
    ): number | null {
        if (this.rootIndex === null) {
            return null;
        }

        return KeyDerivationService.getNextDerivationIndex(
            accounts.map((account: Account) => account.getIndex()),
            this.rootIndex,
            nextDerivationIndex,
        );
    }

    private constructor({
        id,
        type,
        signer,
        accounts,
        rootIndex,
        nextDerivationIndex,
    }: IWalletOptions) {
        this.id = id ?? generateRandomId();
        this.type = type;
        this.signer = signer;
        this.accountManager = new AccountManager(accounts);
        this.rootIndex = rootIndex ?? null;
        this.nextDerivationIndex = this.resolveNextDerivationIndex(
            this.accountManager.getAllAccounts(),
            nextDerivationIndex,
        );
    }

    private static getRootIndex(secret: TDecryptedSecret): number | undefined {
        if (isPrivateKeySecretData(secret)) {
            return undefined;
        }

        return secret.rootHDPath.getIndex();
    }

    public getId(): string {
        return this.id;
    }

    public getType(): WalletTypes {
        return this.type;
    }

    public getSigner(): Signer {
        return this.signer;
    }

    public isUnlocked(): boolean {
        return this.signer.isUnlocked();
    }

    public unlock(
        passwordProvider: SecretsProvider,
        options?: ISigningSessionOptions,
    ): Promise<void> {
        return this.signer.unlock(passwordProvider, options);
    }

    public lock(): void {
        this.signer.lock();
    }

    public isPasswordValid(
        passwordProvider: SecretsProvider,
    ): Promise<boolean> {
        return this.signer.isPasswordValid(passwordProvider);
    }

    public getAccounts(): Account[] {
        return this.accountManager.getAccounts();
    }

    public getAccountsMap(): Map<string, Account> {
        return this.accountManager.getAccountsMap();
    }

    public getHiddenAccounts(): Account[] {
        return this.accountManager.getHiddenAccounts();
    }

    public getAccount(id: string): Account {
        const account: Account | null = this.accountManager.getAccount(id);

        if (!account) {
            throw new UnknownAccountError(this.id, id);
        }

        return account;
    }

    public async runAccountOperation<TResult>(
        accountId: string,
        operation: (account: Account) => Promise<TResult>,
    ): Promise<TResult> {
        const account: Account = this.getAccount(accountId);

        return this.accountOperationsGuard.runAccountOperation(
            this.id,
            accountId,
            () => operation(account),
        );
    }

    public getRootAccountIndex(): number | null {
        return this.rootIndex;
    }

    public getNextDerivationIndex(): number | null {
        return this.nextDerivationIndex;
    }

    @OnlyHDWallet
    @EnsureWalletMutationAllowed
    @EnsureWalletDerivationIsIdle
    public advanceNextDerivationIndex(index: number): void {
        if (!isValidNextDerivationIndex(index)) {
            throw new Error("Invalid next derivation index");
        }

        this.nextDerivationIndex = Math.max(
            this.nextDerivationIndex ?? 0,
            index,
        );
    }

    @OnlyHDWallet
    public async deriveAccount(
        payload: Omit<TCreateAccountPayload, "index">,
        passwordProvider: SecretsProvider,
        persistence?: IAccountDerivationPersistence,
    ): Promise<ICreatedAccountData> {
        return this.walletOperationsGuard.runWalletDerivation(
            this.signer.getId(),
            async () => {
                const secretData = (await CryptoService.decryptSignerData(
                    this.signer.getEncryptedSecret(),
                    passwordProvider,
                )) as IHDSecret;
                const secretProvider = new SecretsProvider(() => secretData);

                const derivationIndex: number = Math.max(
                    this.nextDerivationIndex ?? secretData.rootHDPath.getIndex(),
                    persistence?.nextDerivationIndex ?? 0,
                );
                const nextDerivationIndex: number = derivationIndex + 1;

                return this.accountManager.create(
                    { ...payload, index: derivationIndex },
                    secretProvider,
                    async (created: ICreatedAccountData) => {
                        if (persistence) {
                            await persistence.reserveNextDerivationIndex(
                                nextDerivationIndex,
                            );
                        }

                        this.nextDerivationIndex = nextDerivationIndex;

                        if (persistence) {
                            await persistence.saveAccount(created);
                        }
                    },
                );
            },
        );
    }

    @EnsureWalletDerivationIsIdle
    public ensureCanAddAccounts(accounts: Account[]): void {
        this.accountManager.ensureCanAddAccounts(accounts);
    }

    @EnsureWalletMutationAllowed
    @EnsureWalletDerivationIsIdle
    public addAccounts(accounts: Account[]): void {
        const nextDerivationIndex: number | null =
            this.resolveNextDerivationIndex(
                accounts,
                this.nextDerivationIndex ?? undefined,
            );

        this.accountManager.addAccounts(accounts);
        this.nextDerivationIndex = nextDerivationIndex;
    }

    private getAccountToRemove(id: string): Account {
        const account: Account = this.getAccount(id);

        if (this.getAccounts().length === 1) {
            throw new LastAccountRemovalError(this.id, id);
        }

        return account;
    }

    /** @deprecated Use {@link Wallet.hideAccount} instead. */
    @OnlyHDWallet
    @EnsureAccountIsIdle
    @EnsureAccountVisibilityIsIdle
    @EnsureWalletMutationAllowed
    public removeAccount(id: string): Account {
        const account: Account = this.getAccountToRemove(id);

        return this.accountManager.remove(account.getId());
    }

    // TODO(next-major): Remove together with Wallet.removeAccount.
    /** @deprecated Use {@link Wallet.hideAccount} instead. */
    public async removeAccountWithPersistence(
        id: string,
        persist: () => Promise<void>,
    ): Promise<Account> {
        if (this.type !== WalletTypes.HD) {
            throw new HDWalletOnlyOperationError("removeAccount");
        }

        return this.walletOperationsGuard.runWalletMutation(
            this.signer.getId(),
            () =>
                this.accountOperationsGuard.runAccountVisibilityOperation(
                    this.id,
                    id,
                    async () => {
                        const account: Account = this.getAccountToRemove(id);

                        await persist();

                        return this.accountManager.remove(account.getId());
                    },
                ),
        );
    }

    private getAccountToHide(id: string): Account {
        const account: Account = this.getAccount(id);

        if (account.getIndex() === this.rootIndex) {
            throw new AccountHideRejectedError(
                this.id,
                id,
                AccountHideRejectionReason.ROOT_ACCOUNT,
            );
        }

        if (this.getAccounts().length === 1) {
            throw new AccountHideRejectedError(
                this.id,
                id,
                AccountHideRejectionReason.LAST_VISIBLE_ACCOUNT,
            );
        }

        return account;
    }

    private getAccountToUnhide(id: string): Account {
        const account: Account | null = this.accountManager.getHiddenAccount(id);

        if (!account) {
            throw new UnknownAccountError(this.id, id);
        }

        return account;
    }

    @OnlyHDWallet
    @EnsureAccountIsIdle
    @EnsureAccountVisibilityIsIdle
    @EnsureWalletMutationAllowed
    public hideAccount(id: string): Account {
        const account: Account = this.getAccountToHide(id);

        account.setHidden(true);

        return account;
    }

    @OnlyHDWallet
    @EnsureAccountVisibilityIsIdle
    @EnsureWalletMutationAllowed
    public unhideAccount(id: string): Account {
        const account: Account = this.getAccountToUnhide(id);

        account.setHidden(false);

        return account;
    }

    public getAccountForVisibilityChange(id: string, hidden: boolean): Account {
        if (this.type !== WalletTypes.HD) {
            throw new HDWalletOnlyOperationError(
                hidden ? "hideAccount" : "unhideAccount",
            );
        }

        return hidden ? this.getAccountToHide(id) : this.getAccountToUnhide(id);
    }

    @EnsureWalletMutationAllowed
    public updateAccount(id: string, payload: TEditableAccountOptions): void {
        const account: Account | null = this.accountManager.get(id);

        if (!account) {
            throw new UnknownAccountError(this.id, id);
        }

        account.update(payload);
    }

    public static async createPk(
        accountOptions: TCreateAccountPayload,
        secretProvider: SecretsProvider,
    ): Promise<Wallet> {
        const signer: Signer = await createSigner({
            id: generateRandomId(),
            type: WalletTypes.PRIVATE_KEY,
            secretProvider,
        });

        const initialAccount: Account = await Account.create(
            accountOptions,
            new SecretsProvider(() => secretProvider.getSecret().secret),
        );

        const accounts: Map<string, Account> = new Map([
            [initialAccount.getId(), initialAccount],
        ]);

        return new Wallet({
            type: WalletTypes.PRIVATE_KEY,
            signer,
            accounts,
        });
    }

    public static async createHD(
        options: ICreateHDWalletOptions,
        secretProvider: SecretsProvider,
    ): Promise<Wallet> {
        const rootHDPath = await KeysManager.getInitialHDPathFromOptions(
            options.pathOptions,
        );

        const rootIndex: number = rootHDPath.getIndex();

        const secretProviderFromSigner: SecretsProvider = new SecretsProvider(
            () => {
                const { password, secret } = secretProvider.getSecret();

                return {
                    secret: {
                        rootHDPath: rootHDPath.toString(),
                        seed: secret.seed,
                    },
                    password,
                };
            },
        );

        const signer: Signer = await createSigner({
            id: generateRandomId(),
            type: WalletTypes.HD,
            secretProvider: secretProviderFromSigner,
        });

        const secretProviderFromAccount: SecretsProvider = new SecretsProvider(
            () => {
                return {
                    rootHDPath: rootHDPath,
                    seed: secretProvider.getSecret().secret.seed,
                };
            },
        );

        const initialAccount: Account = await Account.create(
            options.accountOptions,
            secretProviderFromAccount,
        );

        const accounts: Map<string, Account> = new Map([
            [initialAccount.getId(), initialAccount],
        ]);

        return new Wallet({
            type: WalletTypes.HD,
            signer,
            accounts,
            rootIndex,
        });
    }

    public static async importKeyfile(
        {
            walletType,
            encryptedSecret,
            accounts,
            nextDerivationIndex,
        }: IImportKeyfileWalletPayload,
        passwordProvider: SecretsProvider,
    ): Promise<Wallet> {
        const secret: TDecryptedSecret =
            await ImportKeyfileService.decryptKeyfileSecret(
                walletType,
                encryptedSecret,
                passwordProvider,
            );

        if (accounts.length && accounts.every((account) => account.hidden)) {
            throw new InvalidKeyfileError("Wallet must have a visible account");
        }

        const signer: Signer = await createImportedSigner({
            secret,
            passwordProvider,
        });

        const secretProvider: SecretsProvider = new SecretsProvider(
            () => secret,
        );

        const rootIndex: number | undefined = Wallet.getRootIndex(secret);

        const importedAccounts: Account[] =
            await AccountsService.createAccounts(accounts, secretProvider);

        const accountsMap: Map<string, Account> = new Map(
            importedAccounts.map((account: Account) => [
                account.getId(),
                account,
            ]),
        );

        return new Wallet({
            type: walletType,
            signer,
            accounts: accountsMap,
            rootIndex,
            nextDerivationIndex,
        });
    }

    public static async restore(
        payload: IRestoreWalletPayload,
        passwordProvider: SecretsProvider,
    ): Promise<Wallet> {
        const { signerRecord, accountRecords } = payload;

        const secretData: IPrivateKeyCredentials | IHDSecret =
            await CryptoService.decryptSignerData(
                signerRecord.encryptedData,
                passwordProvider,
            );

        // TODO(next-major): Restore the signer with signerRecord.fingerprint once
        // every stored HD signer carries the root-path-aware fingerprint.
        const signer: Signer = restoreSigner({
            ...signerRecord,
            fingerprint: await KeyFingerprintService.fromSecret(secretData),
        });

        const secretProvider = new SecretsProvider(() => secretData);

        const rootIndex: number | undefined = Wallet.getRootIndex(secretData);
        const walletId = generateRandomId();

        const accountsMap: Map<string, Account> = new Map();

        for (const record of accountRecords) {
            if (record.hidden && record.index === rootIndex) {
                throw new AccountHideRejectedError(
                    walletId,
                    record.id,
                    AccountHideRejectionReason.ROOT_ACCOUNT,
                );
            }

            const account: Account = await Account.restore(
                record,
                secretProvider,
            );

            accountsMap.set(account.getId(), account);
        }

        let nextDerivationIndex: number | undefined =
            signerRecord.nextDerivationIndex;

        if (
            nextDerivationIndex === undefined &&
            rootIndex !== undefined &&
            accountsMap.size > 0
        ) {
            nextDerivationIndex = rootIndex + 1;
        }

        return new Wallet({
            id: walletId,
            type: signerRecord.type,
            signer,
            accounts: accountsMap,
            rootIndex,
            nextDerivationIndex,
        });
    }

    public async transfer(
        accountId: string,
        payload: ITransferDetails,
        passwordProvider?: SecretsProvider,
    ): Promise<string> {
        return this.runAccountOperation(accountId, (account: Account) =>
            ApiClientManager.getInstance().runNetworkOperation(() =>
                ApiServiceRegistry.getInstance().transactions.transfer({
                    walletType: this.type,
                    account,
                    signer: this.signer,
                    details: payload,
                    passwordProvider,
                }),
            ),
        );
    }

    public async deploy(
        accountId: string,
        payload: TDeployDetails,
        passwordProvider?: SecretsProvider,
    ): Promise<string> {
        return this.runAccountOperation(accountId, (account: Account) =>
            ApiClientManager.getInstance().runNetworkOperation(() =>
                ApiServiceRegistry.getInstance().transactions.deploy({
                    walletType: this.type,
                    account,
                    signer: this.signer,
                    ...payload,
                    passwordProvider,
                }),
            ),
        );
    }

    public async signDeploy(
        accountId: string,
        payload: TDeployDetails,
        passwordProvider?: SecretsProvider,
        beforeSigning?: TBeforeDeploySigning,
    ): Promise<SignedResult> {
        return this.runAccountOperation(accountId, (account: Account) =>
            ApiClientManager.getInstance().runNetworkOperation(() =>
                ApiServiceRegistry.getInstance().transactions.signDeploy(
                    {
                        walletType: this.type,
                        account,
                        signer: this.signer,
                        ...payload,
                        passwordProvider,
                    },
                    beforeSigning,
                ),
            ),
        );
    }

    public async signTransfer(
        accountId: string,
        payload: ITransferDetails,
        passwordProvider?: SecretsProvider,
        beforeSigning?: TBeforeDeploySigning,
    ): Promise<SignedResult> {
        return this.runAccountOperation(accountId, (account: Account) =>
            ApiClientManager.getInstance().runNetworkOperation(() =>
                ApiServiceRegistry.getInstance().transactions.signTransfer(
                    {
                        walletType: this.type,
                        account,
                        signer: this.signer,
                        details: payload,
                        passwordProvider,
                    },
                    beforeSigning,
                ),
            ),
        );
    }
}
