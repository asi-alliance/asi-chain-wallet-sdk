import type Account from "@domains/Account";
import type { TImportAccountPayload } from "@domains/Account";
import type SecretsProvider from "@domains/SecretsProvider";
import type Wallet from "@domains/Wallet";
import { WalletAction } from "@domains/CustomError";
import AccountsService from "@services/Accounts";
import StorageManager from "@services/StorageManager";
import WalletOperationGuardService from "@services/WalletOperationGuard";
import WalletUniquenessService from "@services/WalletUniqueness";
import {
    ensureValid,
    validateAccountName,
    validateWalletAccountCount,
} from "@utils/validators";

export default class WalletPersistenceService {
    private static async persistAccounts(
        signerId: string,
        accounts: Account[],
        getOpenWallet?: () => Wallet | null,
    ): Promise<void> {
        return WalletOperationGuardService.getInstance().runWalletAction(
            WalletAction.SAVE_ACCOUNTS,
            signerId,
            async () => {
                for (const account of accounts) {
                    ensureValid(validateAccountName(account.getName()), {
                        context: "WalletPersistenceService.saveAccounts",
                    });
                    await WalletUniquenessService.assertAccountIsNotDuplicate(
                        account,
                    );
                }

                if (accounts.length > 0) {
                    const storedAccounts =
                        await StorageManager.getAccountsBySignerId(signerId);
                    ensureValid(
                        validateWalletAccountCount(
                            storedAccounts.length + accounts.length,
                        ),
                        { context: "WalletPersistenceService.saveAccounts" },
                    );
                }

                const wallet: Wallet | null = getOpenWallet?.() ?? null;

                wallet?.ensureCanAddAccounts(accounts);

                await StorageManager.saveAccounts(
                    accounts.map((account: Account) => ({
                        id: account.getId(),
                        account,
                        signerId,
                    })),
                );

                try {
                    const currentWallet: Wallet | null = getOpenWallet?.() ?? null;

                    currentWallet?.addAccounts(accounts);
                } catch (error: unknown) {
                    await StorageManager.deleteMultipleAccounts(
                        accounts.map((account: Account) => account.getId()),
                    );

                    throw error;
                }
            },
        );
    }

    public static async saveAccounts(
        signerId: string,
        accounts: Account[],
    ): Promise<void> {
        return WalletPersistenceService.persistAccounts(signerId, accounts);
    }

    public static async createAccounts(
        signerId: string,
        accounts: TImportAccountPayload[],
        secretProvider: SecretsProvider,
        getOpenWallet?: () => Wallet | null,
    ): Promise<Account[]> {
        return WalletOperationGuardService.getInstance().runWalletMutation(
            signerId,
            async () => {
                const createdAccounts: Account[] =
                    await AccountsService.createAccounts(
                        accounts,
                        secretProvider,
                    );

                await WalletPersistenceService.persistAccounts(
                    signerId,
                    createdAccounts,
                    getOpenWallet,
                );

                return createdAccounts;
            },
        );
    }
}
