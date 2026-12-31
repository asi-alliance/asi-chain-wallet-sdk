import Account, { IAccountRecord } from "@domains/Account";
import type { IAccountStorageRecord } from "@domains/AccountsStorageRepository";
import AccountOperationsGuardService from "@services/AccountOperationsGuard";
import ExportKeyfileService, {
    IWalletKeyfile,
} from "@services/ExportKeyfileService";
import ItemManager from "@services/ItemManager";
import KeyDerivationService from "@services/KeyDerivation";
import Wallet, { IImportKeyfileWalletPayload } from "@domains/Wallet";
import SecretsProvider from "@domains/SecretsProvider";
import StorageAccessGuard from "@services/StorageAccessGuard";
import StorageManager, { IWalletStorageData } from "@services/StorageManager";
import { ISignerRecord, WalletTypes } from "@domains/Signer";
import { ICreatedAccountData } from "@services/AccountManager";
import {
    LastAccountRemovalError,
    UnknownAccountError,
    WalletAction,
    WalletOperationCancelledError,
} from "@domains/CustomError";
import WalletOperationGuardService from "@services/WalletOperationGuard";
import WalletPersistenceService from "@services/WalletPersistence";
import WalletUniquenessService from "@services/WalletUniqueness";
import LegacyFingerprintService from "@services/LegacyFingerprint";
import { ensureValid, validateWalletAccountCount } from "@utils/index";

export interface IAccountMetadata {
    id: string;
    name: string;
    index: number | null;
}

export interface IWalletMetadata {
    signerId: string;
    type: WalletTypes;
    accounts: IAccountMetadata[];
    // TODO(next-major): Make hiddenAccounts required.
    hiddenAccounts?: IAccountMetadata[];
}

export interface ICreateHDWalletParams {
    accountName: string;
    index?: number;
}

export interface IDerivedAccount {
    accountId: string;
    account: Account;
}

export default class WalletManager extends ItemManager<Wallet> {
    private static readonly operationsGuard: WalletOperationGuardService =
        WalletOperationGuardService.getInstance();

    private ensureWalletIsOpen(wallet: Wallet): void {
        if (this.get(wallet.getId()) !== wallet) {
            throw new WalletOperationCancelledError(wallet.getSigner().getId());
        }
    }

    private static getStoredNextDerivationIndex(
        wallet: Wallet,
        signerRecord: ISignerRecord,
        storedAccounts: IAccountRecord[],
    ): number {
        return KeyDerivationService.getNextDerivationIndex(
            storedAccounts.map((account: IAccountRecord) => account.index),
            wallet.getRootAccountIndex() ?? 0,
            signerRecord.nextDerivationIndex,
        );
    }

    private async persist(
        wallet: Wallet,
        passwordProvider: SecretsProvider,
    ): Promise<void> {
        const signerId: string = wallet.getSigner().getId();

        return WalletManager.operationsGuard.runWalletCreation(
            wallet,
            async () => {
                // TODO(next-major): Remove together with LegacyFingerprintService.
                await LegacyFingerprintService.assertWalletIsNotLegacyDuplicate(
                    wallet,
                    passwordProvider,
                );

                await WalletUniquenessService.assertWalletIsNotDuplicate(
                    wallet,
                );

                await StorageManager.saveWallet({ signerId, wallet });

                this.add(wallet.getId(), wallet);
            },
        );
    }

    public async createHD(
        { accountName, index }: ICreateHDWalletParams,
        secretProvider: SecretsProvider,
    ): Promise<Wallet> {
        const wallet: Wallet = await Wallet.createHD(
            {
                pathOptions: { index: index ?? 0 },
                accountOptions: { name: accountName },
            },
            secretProvider,
        );

        await this.persist(wallet, secretProvider);

        return wallet;
    }

    public async createPrivateKey(
        accountName: string,
        secretProvider: SecretsProvider,
    ): Promise<Wallet> {
        const wallet: Wallet = await Wallet.createPk(
            { name: accountName },
            secretProvider,
        );

        await this.persist(wallet, secretProvider);

        return wallet;
    }

    public getBySignerId(signerId: string): Wallet | null {
        return (
            this.getAll().find(
                (wallet: Wallet) => wallet.getSigner().getId() === signerId,
            ) ?? null
        );
    }

    public async exportWalletKeyfile(
        walletId: string,
        passwordProvider: SecretsProvider,
    ): Promise<IWalletKeyfile> {
        const wallet: Wallet | null = this.get(walletId);

        if (!wallet) {
            WalletManager.operationsGuard.ensureWalletNotBeingRemoved(walletId);

            throw new Error(
                "WalletManager.exportWalletKeyfile: unknown wallet id",
            );
        }

        const signerId: string = wallet.getSigner().getId();

        return WalletManager.operationsGuard.runWalletExport(
            signerId,
            async () => {
                const signerRecord: ISignerRecord =
                    await StorageAccessGuard.runShared(() =>
                        StorageManager.getSigner(signerId),
                    );

                return ExportKeyfileService.exportWalletKeyfile(
                    wallet,
                    passwordProvider,
                    signerRecord.nextDerivationIndex,
                );
            },
        );
    }

    public async importKeyfile(
        payload: IImportKeyfileWalletPayload,
        passwordProvider: SecretsProvider,
    ): Promise<Wallet> {
        const wallet: Wallet = await Wallet.importKeyfile(
            payload,
            passwordProvider,
        );

        await this.persist(wallet, passwordProvider);

        return wallet;
    }

    public async open(
        signerId: string,
        passwordProvider: SecretsProvider,
    ): Promise<Wallet> {
        return WalletManager.operationsGuard.runWalletAction(
            WalletAction.OPEN,
            signerId,
            async () => {
                const wallet: Wallet = await StorageManager.getWallet({
                    signerId,
                    passwordProvider,
                });

                const nextDerivationIndex: number | null =
                    wallet.getNextDerivationIndex();

                if (nextDerivationIndex !== null) {
                    const signerRecord: ISignerRecord =
                        await StorageManager.getSigner(signerId);

                    await WalletPersistenceService.persistNextDerivationIndex(
                        signerRecord,
                        nextDerivationIndex,
                    );
                }

                await LegacyFingerprintService.upgradeSignerFingerprint(wallet);

                this.add(wallet.getId(), wallet);

                return wallet;
            },
        );
    }

    public close(walletId: string): void {
        const wallet: Wallet | null = this.get(walletId);

        if (!wallet) {
            throw new Error(`Wallet ${walletId} is not open`);
        }

        wallet.lock();

        this.remove(walletId);
    }

    private async deletePersistedData(signerId: string): Promise<void> {
        const accountIds: string[] = (
            await StorageManager.getAccountsBySignerId(signerId)
        ).map((accountRecord: IAccountRecord) => accountRecord.id);

        if (accountIds.length) {
            await StorageManager.deleteMultipleAccounts(accountIds);
        }

        await StorageManager.deleteTransactionReservationsBySignerId(signerId);
        await StorageManager.deleteSigner(signerId);
    }

    public async deletePersisted(wallet: Wallet): Promise<void> {
        const signerId: string = wallet.getSigner().getId();

        return WalletManager.operationsGuard.runWalletAction(
            WalletAction.SAVE_ACCOUNTS,
            signerId,
            () => this.deletePersistedData(signerId),
        );
    }

    public async delete(id: string): Promise<Wallet> {
        const currentWallet: Wallet | null = this.get(id);

        if (!currentWallet) {
            throw new Error("ItemManager.remove: not found item by id");
        }

        const signerId: string = currentWallet.getSigner().getId();

        return WalletManager.operationsGuard.runWalletRemoval(
            currentWallet,
            () =>
                WalletManager.operationsGuard.runWalletAction(
                    WalletAction.SAVE_ACCOUNTS,
                    signerId,
                    async () => {
                        super.remove(id);

                        await this.deletePersistedData(signerId);

                        return currentWallet;
                    },
                ),
        );
    }

    public async deriveAccount(
        walletId: string,
        accountName: string,
        passwordProvider: SecretsProvider,
    ): Promise<IDerivedAccount> {
        const wallet: Wallet | null = this.get(walletId);

        if (!wallet) {
            throw new Error("WalletManager.deriveAccount: unknown wallet id");
        }

        const signerId: string = wallet.getSigner().getId();

        return WalletManager.operationsGuard.runWalletAction(
            WalletAction.DERIVE_ACCOUNT,
            signerId,
            async () => {
                const storedAccounts: IAccountRecord[] =
                    await StorageManager.getAccountsBySignerId(signerId);
                const signerRecord: ISignerRecord =
                    await StorageManager.getSigner(signerId);

                this.ensureWalletIsOpen(wallet);
                ensureValid(
                    validateWalletAccountCount(storedAccounts.length + 1),
                    { context: "WalletManager.deriveAccount" },
                );

                const nextDerivationIndex: number =
                    WalletManager.getStoredNextDerivationIndex(
                        wallet,
                        signerRecord,
                        storedAccounts,
                    );

                return wallet.deriveAccount(
                    { name: accountName },
                    passwordProvider,
                    {
                        nextDerivationIndex,
                        reserveNextDerivationIndex: async (index: number) => {
                            this.ensureWalletIsOpen(wallet);

                            await WalletPersistenceService.persistNextDerivationIndex(
                                signerRecord,
                                index,
                            );
                        },
                        saveAccount: async ({
                            account,
                            accountId,
                        }: ICreatedAccountData) => {
                            this.ensureWalletIsOpen(wallet);

                            await StorageManager.saveAccount({
                                id: accountId,
                                account,
                                signerId,
                            });
                        },
                    },
                );
            },
        );
    }

    private static async persistAccountRemoval(
        wallet: Wallet,
        accountId: string,
    ): Promise<void> {
        const signerId: string = wallet.getSigner().getId();
        const storedAccounts: IAccountRecord[] =
            await StorageManager.getAccountsBySignerId(signerId);
        const storedAccount: IAccountRecord | undefined = storedAccounts.find(
            (account: IAccountRecord) => account.id === accountId,
        );

        if (storedAccount?.hidden) {
            throw new UnknownAccountError(wallet.getId(), accountId);
        }

        const visibleAccountCount: number = storedAccounts.filter(
            (account: IAccountRecord) => !account.hidden,
        ).length;

        if (storedAccount && visibleAccountCount === 1) {
            throw new LastAccountRemovalError(wallet.getId(), accountId);
        }

        const signerRecord: ISignerRecord =
            await StorageManager.getSigner(signerId);
        const nextDerivationIndex: number = Math.max(
            wallet.getNextDerivationIndex() ?? 0,
            WalletManager.getStoredNextDerivationIndex(
                wallet,
                signerRecord,
                storedAccounts,
            ),
        );

        await WalletPersistenceService.persistNextDerivationIndex(
            signerRecord,
            nextDerivationIndex,
        );

        await StorageManager.deleteAccount(accountId);
    }

    public async removeAccount(
        walletId: string,
        accountId: string,
    ): Promise<Account> {
        const currentWallet: Wallet | null = this.get(walletId);

        if (!currentWallet) {
            throw new Error("WalletManager.removeAccount: unknown wallet id");
        }

        const signerId: string = currentWallet.getSigner().getId();

        return WalletManager.operationsGuard.runWalletAction(
            WalletAction.SAVE_ACCOUNTS,
            signerId,
            () =>
                currentWallet.removeAccountWithPersistence(
                    accountId,
                    () =>
                        WalletManager.persistAccountRemoval(
                            currentWallet,
                            accountId,
                        ),
                ),
        );
    }

    private async findAccountWithPersistedVisibility(
        wallet: Wallet,
        accountId: string,
        hidden: boolean,
    ): Promise<Account | null> {
        const accounts: Account[] = hidden
            ? wallet.getHiddenAccounts()
            : wallet.getAccounts();
        const account: Account | undefined = accounts.find(
            (candidate: Account) => candidate.getId() === accountId,
        );

        if (!account || account.getIndex() === wallet.getRootAccountIndex()) {
            return null;
        }

        const records: IAccountStorageRecord[] =
            await StorageManager.getAccountsBySignerId(
                wallet.getSigner().getId(),
            );
        const record: IAccountStorageRecord | undefined = records.find(
            (candidate: IAccountStorageRecord) => candidate.id === accountId,
        );

        if (
            !record ||
            record.hidden !== hidden ||
            record.fingerprint !== account.getFingerprint()
        ) {
            return null;
        }

        return account;
    }

    private setAccountVisibility(
        wallet: Wallet,
        accountId: string,
        hidden: boolean,
        allowAlreadyPersisted: boolean,
    ): Promise<Account> {
        const guard: AccountOperationsGuardService =
            AccountOperationsGuardService.getInstance();

        return WalletManager.operationsGuard.runWalletMutation(
            wallet.getSigner().getId(),
            () =>
                guard.runAccountVisibilityOperation(
                    wallet.getId(),
                    accountId,
                    async () => {
                        let account: Account;
                        try {
                            account = wallet.getAccountForVisibilityChange(
                                accountId,
                                hidden,
                            );
                        } catch (error: unknown) {
                            if (
                                !allowAlreadyPersisted ||
                                !(error instanceof UnknownAccountError)
                            ) {
                                throw error;
                            }

                            const persistedAccount: Account | null =
                                await this.findAccountWithPersistedVisibility(
                                    wallet,
                                    accountId,
                                    hidden,
                                );

                            if (!persistedAccount) {
                                throw error;
                            }

                            return persistedAccount;
                        }

                        await StorageManager.updateAccount(accountId, {
                            hidden,
                        });

                        account.setHidden(hidden);

                        return account;
                    },
                ),
        );
    }

    public async hideAccount(
        walletId: string,
        accountId: string,
        allowAlreadyPersisted: boolean = false,
    ): Promise<Account> {
        const currentWallet: Wallet | null = this.get(walletId);

        if (!currentWallet) {
            throw new Error("WalletManager.hideAccount: unknown wallet id");
        }

        return this.setAccountVisibility(
            currentWallet,
            accountId,
            true,
            allowAlreadyPersisted,
        );
    }

    public async unhideAccount(
        walletId: string,
        accountId: string,
        allowAlreadyPersisted: boolean = false,
    ): Promise<Account> {
        const currentWallet: Wallet | null = this.get(walletId);

        if (!currentWallet) {
            throw new Error("WalletManager.unhideAccount: unknown wallet id");
        }

        return this.setAccountVisibility(
            currentWallet,
            accountId,
            false,
            allowAlreadyPersisted,
        );
    }

    public async renameAccount(
        walletId: string,
        accountId: string,
        name: string,
    ): Promise<void> {
        const currentWallet: Wallet | null = this.get(walletId);

        if (!currentWallet) {
            throw new Error("WalletManager.renameAccount: unknown wallet id");
        }

        return WalletManager.operationsGuard.runWalletMutation(
            currentWallet.getSigner().getId(),
            async () => {
                if (name === undefined) {
                    throw new Error(
                        "WalletManager.renameAccount: Account name is required",
                    );
                }

                currentWallet.updateAccount(accountId, { name });

                await StorageManager.updateAccount(accountId, { name });
            },
        );
    }

    public getAccount(walletId: string, accountId: string): Account {
        const currentWallet: Wallet | null = this.get(walletId);

        if (!currentWallet) {
            throw new Error("WalletManager.getAccount: unknown wallet id");
        }

        return currentWallet.getAccount(accountId);
    }

    private static toAccountsMetadata(
        accounts: IAccountRecord[],
    ): IAccountMetadata[] {
        return accounts
            .map((account: IAccountRecord) => ({
                id: account.id,
                name: account.name,
                index: account.index,
            }))
            .sort((first: IAccountMetadata, second: IAccountMetadata) =>
                KeyDerivationService.compareIndexes(first.index, second.index),
            );
    }

    public async getPublicWalletsMetadata(): Promise<IWalletMetadata[]> {
        const walletsData: IWalletStorageData[] =
            await StorageManager.getWallets();

        return walletsData.map(({ signer, accounts }: IWalletStorageData) => ({
            signerId: signer.id,
            type: signer.type,
            accounts: WalletManager.toAccountsMetadata(
                accounts.filter((account: IAccountRecord) => !account.hidden),
            ),
            hiddenAccounts: WalletManager.toAccountsMetadata(
                accounts.filter((account: IAccountRecord) => account.hidden),
            ),
        }));
    }

    public async count(): Promise<number> {
        return this.items.size;
    }

    public async countInStorage(): Promise<number> {
        return (await StorageManager.getSigners()).length;
    }
}
