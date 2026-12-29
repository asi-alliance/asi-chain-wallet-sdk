import Account, { IAccountRecord } from "@domains/Account";
import type { IAccountStorageRecord } from "@domains/AccountsStorageRepository";
import AccountOperationsGuardService from "@services/AccountOperationsGuard";
import ItemManager from "@services/ItemManager";
import KeyDerivationService from "@services/KeyDerivation";
import Wallet, { IImportKeyfileWalletPayload } from "@domains/Wallet";
import SecretsProvider from "@domains/SecretsProvider";
import StorageManager, { IWalletStorageData } from "@services/StorageManager";
import { WalletTypes } from "@domains/Signer";
import {
    UnknownAccountError,
    WalletAction,
    WalletOperationCancelledError,
} from "@domains/CustomError";
import WalletOperationGuardService from "@services/WalletOperationGuard";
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

    public async deletePersisted(wallet: Wallet): Promise<void> {
        const signerId: string = wallet.getSigner().getId();

        return WalletManager.operationsGuard.runWalletMutation(
            signerId,
            async () => {
                const accountIds: string[] = (
                    await StorageManager.getAccountsBySignerId(signerId)
                ).map((accountRecord: IAccountRecord) => accountRecord.id);

                if (accountIds.length) {
                    await StorageManager.deleteMultipleAccounts(accountIds);
                }

                await StorageManager.deleteTransactionReservationsBySignerId(
                    signerId,
                );
                await StorageManager.deleteSigner(signerId);
            },
        );
    }

    public async delete(id: string): Promise<Wallet> {
        const currentWallet: Wallet | null = this.get(id);

        if (!currentWallet) {
            throw new Error("ItemManager.remove: not found item by id");
        }

        return WalletManager.operationsGuard.runWalletRemoval(
            currentWallet,
            async () => {
                super.remove(id);

                await this.deletePersisted(currentWallet);

                return currentWallet;
            },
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

                this.ensureWalletIsOpen(wallet);
                ensureValid(
                    validateWalletAccountCount(storedAccounts.length + 1),
                    { context: "WalletManager.deriveAccount" },
                );

                const { account, accountId } = await wallet.deriveAccount(
                    { name: accountName },
                    passwordProvider,
                );

                this.ensureWalletIsOpen(wallet);
                await StorageManager.saveAccount({
                    id: accountId,
                    account,
                    signerId,
                });

                return { accountId, account };
            },
        );
    }

    public async removeAccount(
        walletId: string,
        accountId: string,
    ): Promise<Account> {
        const currentWallet: Wallet | null = this.get(walletId);

        if (!currentWallet) {
            throw new Error("WalletManager.removeAccount: unknown wallet id");
        }

        return WalletManager.operationsGuard.runWalletMutation(
            currentWallet.getSigner().getId(),
            async () => {
                const removedAccount: Account =
                    currentWallet.removeAccount(accountId);

                await StorageManager.deleteAccount(accountId);

                return removedAccount;
            },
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
