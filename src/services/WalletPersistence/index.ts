import type Account from "@domains/Account";
import type { IAccountRecord, TImportAccountPayload } from "@domains/Account";
import type SecretsProvider from "@domains/SecretsProvider";
import { ISignerRecord, WalletTypes } from "@domains/Signer";
import type Wallet from "@domains/Wallet";
import { WalletAction } from "@domains/CustomError";
import AccountsService from "@services/Accounts";
import KeyDerivationService from "@services/KeyDerivation";
import StorageManager from "@services/StorageManager";
import WalletOperationGuardService from "@services/WalletOperationGuard";
import WalletUniquenessService from "@services/WalletUniqueness";
import { isValidNextDerivationIndex } from "@utils/guards";
import {
    ensureValid,
    validateAccountName,
    validateWalletAccountCount,
} from "@utils/validators";

export default class WalletPersistenceService {
    public static async persistNextDerivationIndex(
        signerRecord: ISignerRecord,
        nextDerivationIndex: number,
    ): Promise<void> {
        if (
            signerRecord.nextDerivationIndex !== undefined &&
            signerRecord.nextDerivationIndex >= nextDerivationIndex
        ) {
            return;
        }

        await StorageManager.updateSigner(signerRecord.id, {
            nextDerivationIndex,
        });
    }

    private static async reserveAccountsDerivationIndex(
        signerRecord: ISignerRecord,
        storedAccounts: IAccountRecord[],
        accounts: Account[],
        wallet: Wallet | null,
        importedNextDerivationIndex: number = 0,
    ): Promise<number | null> {
        if (signerRecord.type !== WalletTypes.HD) {
            return null;
        }

        if (!isValidNextDerivationIndex(importedNextDerivationIndex)) {
            throw new Error("Invalid next derivation index");
        }

        const accountIndexes: (number | null)[] = [
            ...storedAccounts.map((account) => account.index),
            ...accounts.map((account) => account.getIndex()),
        ];
        const nextDerivationIndex: number = Math.max(
            KeyDerivationService.getNextDerivationIndex(
                accountIndexes,
                wallet?.getRootAccountIndex() ?? 0,
                signerRecord.nextDerivationIndex,
            ),
            wallet?.getNextDerivationIndex() ?? 0,
            importedNextDerivationIndex,
        );

        await WalletPersistenceService.persistNextDerivationIndex(
            signerRecord,
            nextDerivationIndex,
        );

        wallet?.advanceNextDerivationIndex(nextDerivationIndex);

        return nextDerivationIndex;
    }

    private static async persistAccounts(
        signerRecord: ISignerRecord,
        accounts: Account[],
        getOpenWallet?: () => Wallet | null,
        importedNextDerivationIndex?: number,
    ): Promise<void> {
        if (!accounts.length && importedNextDerivationIndex === undefined) {
            return;
        }

        const signerId: string = signerRecord.id;

        for (const account of accounts) {
            ensureValid(validateAccountName(account.getName()), {
                context: "WalletPersistenceService.saveAccounts",
            });
            await WalletUniquenessService.assertAccountIsNotDuplicate(account);
        }

        const storedAccounts: IAccountRecord[] =
            await StorageManager.getAccountsBySignerId(signerId);

        if (accounts.length > 0) {
            ensureValid(
                validateWalletAccountCount(
                    storedAccounts.length + accounts.length,
                ),
                { context: "WalletPersistenceService.saveAccounts" },
            );
        }

        const wallet: Wallet | null = getOpenWallet?.() ?? null;

        wallet?.ensureCanAddAccounts(accounts);

        const nextDerivationIndex: number | null =
            await WalletPersistenceService.reserveAccountsDerivationIndex(
                signerRecord,
                storedAccounts,
                accounts,
                wallet,
                importedNextDerivationIndex,
            );

        await StorageManager.saveAccounts(
            accounts.map((account: Account) => ({
                id: account.getId(),
                account,
                signerId,
            })),
        );

        try {
            const currentWallet: Wallet | null = getOpenWallet?.() ?? null;

            if (nextDerivationIndex !== null && currentWallet !== wallet) {
                currentWallet?.advanceNextDerivationIndex(nextDerivationIndex);
            }

            currentWallet?.addAccounts(accounts);
        } catch (error: unknown) {
            await StorageManager.deleteMultipleAccounts(
                accounts.map((account: Account) => account.getId()),
            );

            throw error;
        }
    }

    public static async saveAccounts(
        signerId: string,
        accounts: Account[],
    ): Promise<void> {
        return WalletOperationGuardService.getInstance().runWalletAction(
            WalletAction.SAVE_ACCOUNTS,
            signerId,
            async () => {
                if (!accounts.length) {
                    return;
                }

                const signerRecord: ISignerRecord =
                    await StorageManager.getSigner(signerId);

                await WalletPersistenceService.persistAccounts(
                    signerRecord,
                    accounts,
                );
            },
        );
    }

    public static async createAccounts(
        signerId: string,
        accounts: TImportAccountPayload[],
        secretProvider: SecretsProvider,
        getOpenWallet?: () => Wallet | null,
        importedNextDerivationIndex?: number,
    ): Promise<Account[]> {
        return WalletOperationGuardService.getInstance().runWalletAction(
            WalletAction.SAVE_ACCOUNTS,
            signerId,
            async () => {
                const signerRecord: ISignerRecord =
                    await StorageManager.getSigner(signerId);
                const createdAccounts: Account[] =
                    await AccountsService.createAccounts(
                        accounts,
                        secretProvider,
                    );

                await WalletPersistenceService.persistAccounts(
                    signerRecord,
                    createdAccounts,
                    getOpenWallet,
                    importedNextDerivationIndex,
                );

                return createdAccounts;
            },
        );
    }
}
