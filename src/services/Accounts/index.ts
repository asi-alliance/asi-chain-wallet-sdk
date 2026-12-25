import Account, { TImportAccountPayload } from "@domains/Account";
import { InvalidKeyfileError } from "@domains/CustomError";
import SecretsProvider, { TDecryptedSecret } from "@domains/SecretsProvider";
import { isPrivateKeySecretData } from "@utils/guards";
import {
    validateAccountName,
    validateWalletAccountCount,
} from "@utils/validators";

export default class AccountsService {
    public static async createAccounts(
        accounts: TImportAccountPayload[],
        secretProvider: SecretsProvider,
    ): Promise<Account[]> {
        const createdAccounts: Account[] = [];

        const countValidation = validateWalletAccountCount(accounts.length);
        if (!countValidation.isValid) {
            throw new InvalidKeyfileError(countValidation.error);
        }

        for (const account of accounts) {
            const nameValidation = validateAccountName(account.name);
            if (!nameValidation.isValid) {
                throw new InvalidKeyfileError(nameValidation.error);
            }
        }

        if (accounts.some((account) => account.hidden)) {
            const secret: TDecryptedSecret = secretProvider.getSecret();

            if (
                isPrivateKeySecretData(secret) ||
                accounts.some(
                    (account) =>
                        account.hidden &&
                        (account.index === undefined ||
                            account.index === secret.rootHDPath.getIndex()),
                )
            ) {
                throw new InvalidKeyfileError(
                    "Keyfile cannot hide a root or private key account",
                );
            }
        }

        for (const accountOptions of accounts) {
            const account: Account = await Account.create(
                accountOptions,
                secretProvider,
            );

            if (accountOptions.hidden) {
                account.setHidden(true);
            }

            createdAccounts.push(account);
        }

        return createdAccounts;
    }
}
