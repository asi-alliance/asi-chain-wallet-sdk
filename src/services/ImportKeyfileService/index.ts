import {
    InvalidKeyfileError,
    InvalidKeyfilePasswordError,
    InvalidPasswordError,
} from "@domains/CustomError";
import SecretsProvider, { TDecryptedSecret } from "@domains/SecretsProvider";
import { WalletTypes } from "@domains/Signer";
import type { IImportKeyfileWalletPayload } from "@domains/Wallet";
import type {
    IKeyfileWalletAccount,
    IKeyfileWalletAccounts,
} from "@services/KeyfileSerializer";
import CryptoService, { EncryptedData } from "@services/Crypto";
import KeyDerivationService from "@services/KeyDerivation";
import type { IWalletKeyfile } from "@services/ExportKeyfileService";
import { isPrivateKeySecretData } from "@utils/guards";
import { selectByField } from "@utils/functions";
import {
    validateWalletKeyfile,
    validateWalletKeyfileAccountsPayload,
} from "@utils/validators";

export interface IImportWalletKeyfileOptions {
    accountIndexes?: number[];
}

export default class ImportKeyfileService {
    public static fromJSON(source: string): unknown {
        try {
            return JSON.parse(source);
        } catch {
            throw new InvalidKeyfileError("Keyfile is not a valid JSON");
        }
    }

    public static parseWalletKeyfile(source: unknown): IWalletKeyfile {
        const keyfileSource: unknown =
            typeof source === "string"
                ? ImportKeyfileService.fromJSON(source)
                : source;

        const { isValid, error } = validateWalletKeyfile(keyfileSource);

        if (!isValid) {
            throw new InvalidKeyfileError(error);
        }

        return keyfileSource as IWalletKeyfile;
    }

    public static async decryptKeyfileAccounts(
        keyfile: IWalletKeyfile,
        passwordProvider: SecretsProvider,
    ): Promise<IKeyfileWalletAccount[]> {
        const { accounts }: IKeyfileWalletAccounts =
            await ImportKeyfileService.decryptWalletAccounts(
                keyfile,
                passwordProvider,
            );

        return accounts;
    }

    private static async decryptWalletAccounts(
        keyfile: IWalletKeyfile,
        passwordProvider: SecretsProvider,
    ): Promise<IKeyfileWalletAccounts> {
        let serializedAccounts: string;

        try {
            serializedAccounts = await CryptoService.decryptWithPassword(
                keyfile.encryptedAccounts,
                passwordProvider.getSecret().password,
            );
        } catch (error: unknown) {
            if (error instanceof InvalidPasswordError) {
                throw new InvalidKeyfilePasswordError();
            }

            throw error;
        }

        const decodedAccounts: unknown =
            ImportKeyfileService.fromJSON(serializedAccounts);

        const payload: unknown = Array.isArray(decodedAccounts)
            ? { accounts: decodedAccounts }
            : decodedAccounts;

        const { isValid, error } = validateWalletKeyfileAccountsPayload(
            payload,
            keyfile.walletType,
        );

        if (!isValid) {
            throw new InvalidKeyfileError(error);
        }

        return payload as IKeyfileWalletAccounts;
    }

    private static selectAccounts(
        accounts: IKeyfileWalletAccount[],
        accountIndexes?: number[],
    ): IKeyfileWalletAccount[] {
        if (!accountIndexes) {
            return accounts;
        }

        if (!accountIndexes.length) {
            throw new InvalidKeyfileError(
                "No keyfile accounts selected for import",
            );
        }

        const { selected, missingValues } = selectByField(
            accounts,
            "index",
            accountIndexes,
        );

        if (missingValues.length) {
            throw new InvalidKeyfileError(
                `Keyfile has no accounts with indexes ${missingValues.join(", ")}`,
            );
        }

        return selected;
    }

    public static async decryptKeyfileSecret(
        walletType: WalletTypes,
        encryptedSecret: EncryptedData,
        passwordProvider: SecretsProvider,
    ): Promise<TDecryptedSecret> {
        let secret: TDecryptedSecret;

        try {
            secret = await CryptoService.decryptSignerData(
                encryptedSecret,
                passwordProvider,
            );
        } catch (error: unknown) {
            if (error instanceof InvalidPasswordError) {
                throw new InvalidKeyfilePasswordError();
            }

            throw error;
        }

        const isPrivateKeyWalletKeyfile: boolean =
            walletType === WalletTypes.PRIVATE_KEY;

        if (isPrivateKeySecretData(secret) !== isPrivateKeyWalletKeyfile) {
            throw new InvalidKeyfileError(
                "Keyfile secret does not match its wallet type",
            );
        }

        return secret;
    }

    public static async toImportPayload(
        keyfile: IWalletKeyfile,
        passwordProvider: SecretsProvider,
        options?: IImportWalletKeyfileOptions,
    ): Promise<IImportKeyfileWalletPayload> {
        const { accounts, nextDerivationIndex }: IKeyfileWalletAccounts =
            await ImportKeyfileService.decryptWalletAccounts(
                keyfile,
                passwordProvider,
            );

        const selectedAccounts: IKeyfileWalletAccount[] =
            ImportKeyfileService.selectAccounts(
                accounts,
                options?.accountIndexes,
            );

        let minimumNextDerivationIndex: number | undefined = nextDerivationIndex;

        if (
            keyfile.walletType === WalletTypes.HD &&
            minimumNextDerivationIndex === undefined
        ) {
            const secret: TDecryptedSecret =
                await ImportKeyfileService.decryptKeyfileSecret(
                    keyfile.walletType,
                    keyfile.encryptedPrivateData,
                    passwordProvider,
                );

            if (!isPrivateKeySecretData(secret)) {
                minimumNextDerivationIndex = secret.rootHDPath.getIndex() + 1;
            }
        }

        const importedNextDerivationIndex: number | undefined =
            keyfile.walletType === WalletTypes.HD
                ? KeyDerivationService.getNextDerivationIndex(
                      accounts.map((account) => account.index),
                      0,
                      minimumNextDerivationIndex,
                  )
                : undefined;

        return {
            walletType: keyfile.walletType,
            encryptedSecret: keyfile.encryptedPrivateData,
            accounts: selectedAccounts.map(
                ({ name, index, hidden }: IKeyfileWalletAccount) => ({
                    name,
                    index: index ?? undefined,
                    ...(hidden ? { hidden } : {}),
                }),
            ),
            ...(importedNextDerivationIndex !== undefined
                ? { nextDerivationIndex: importedNextDerivationIndex }
                : {}),
        };
    }
}
