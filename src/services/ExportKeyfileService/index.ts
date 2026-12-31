import {
    ASI_WALLET_KEYFILE_VERSION,
    ExportFormat,
    KeyfileTypes,
    TRANSACTIONS_CSV_HEADERS,
} from "@config/index";
import Account from "@domains/Account";
import Wallet from "@domains/Wallet";
import { Transaction } from "@domains/Transaction";
import SecretsProvider from "@domains/SecretsProvider";
import {
    InvalidKeyfileError,
    InvalidKeyfilePasswordError,
    UnknownErrorReason,
} from "@domains/CustomError";
import KeyfileSerializer, {
    IKeyfileAccount,
    IKeyfileWallet,
} from "@services/KeyfileSerializer";
import WalletOperationGuardService from "@services/WalletOperationGuard";
import {
    getErrorMessage,
    validateWalletKeyfileDerivationIndex,
} from "@utils/index";

export interface IKeyfileEnvelope {
    version: number;
    type: string;
    timestamp: string;
}

export interface IAccountKeyfile extends IKeyfileEnvelope {
    account: IKeyfileAccount;
}

export interface IWalletKeyfile extends IKeyfileEnvelope, IKeyfileWallet {}

const JSON_REPLACER: Parameters<typeof JSON.stringify>[1] = null;
const JSON_INDENT: Parameters<typeof JSON.stringify>[2] = 2;
const CSV_FORMULA_PREFIX_REGEX: RegExp = /^[=+\-@\t\r]/;
const CSV_TEXT_PREFIX: string = "'";

export default class ExportKeyfileService {
    public static toJSON(data: unknown): string {
        return JSON.stringify(data, JSON_REPLACER, JSON_INDENT);
    }

    private static createKeyfileEnvelope(type: KeyfileTypes): IKeyfileEnvelope {
        return {
            version: ASI_WALLET_KEYFILE_VERSION,
            type,
            timestamp: new Date().toISOString(),
        };
    }

    public static exportAccountKeyfile(account: Account): IAccountKeyfile {
        return {
            ...ExportKeyfileService.createKeyfileEnvelope(KeyfileTypes.ACCOUNT),
            account: KeyfileSerializer.serializeAccount(account),
        };
    }

    public static async exportWalletKeyfile(
        wallet: Wallet,
        passwordProvider: SecretsProvider,
        persistedNextDerivationIndex?: number,
    ): Promise<IWalletKeyfile> {
        return WalletOperationGuardService.getInstance().runWalletExport(
            wallet.getSigner().getId(),
            async () => {
                if (!(await wallet.isPasswordValid(passwordProvider))) {
                    throw new InvalidKeyfilePasswordError(
                        "Wallet keyfile cannot be exported with the provided password",
                    );
                }

                const { isValid, error } = validateWalletKeyfileDerivationIndex(
                    persistedNextDerivationIndex,
                    wallet.getType(),
                );

                if (!isValid) {
                    throw new InvalidKeyfileError(
                        `Wallet keyfile cannot be created: ${error}`,
                    );
                }

                let serializedWallet: IKeyfileWallet;

                try {
                    serializedWallet = await KeyfileSerializer.serializeWallet(
                        wallet,
                        passwordProvider,
                        persistedNextDerivationIndex,
                    );
                } catch (error: unknown) {
                    throw new InvalidKeyfileError(
                        `Wallet keyfile cannot be created: ${getErrorMessage(
                            error,
                            UnknownErrorReason.CRYPTO,
                        )}`,
                    );
                }

                return {
                    ...ExportKeyfileService.createKeyfileEnvelope(
                        KeyfileTypes.WALLET,
                    ),
                    ...serializedWallet,
                };
            },
        );
    }

    private static escapeCsvValue(value: string): string {
        const safeValue: string = CSV_FORMULA_PREFIX_REGEX.test(value)
            ? `${CSV_TEXT_PREFIX}${value}`
            : value;

        return `"${safeValue.replace(/"/g, '""')}"`;
    }

    public static transactionsToCsv(transactions: Transaction[]): string {
        const rows: string[] = transactions.map((transaction: Transaction) => {
            const date: Date = new Date(transaction.timestamp);

            return [
                date.toLocaleDateString(),
                date.toLocaleTimeString(),
                transaction.type,
                transaction.status,
                transaction.from,
                transaction.to ?? "",
                transaction.amount ?? "",
                transaction.gasCost ?? "",
                transaction.deployId ?? "",
                transaction.blockHash ?? "",
                transaction.networkId,
            ]
                .map(ExportKeyfileService.escapeCsvValue)
                .join(",");
        });

        return [
            TRANSACTIONS_CSV_HEADERS.map(
                ExportKeyfileService.escapeCsvValue,
            ).join(","),
            ...rows,
        ].join("\r\n");
    }

    public static exportTransactions(
        transactions: Transaction[],
        format: ExportFormat = ExportFormat.JSON,
    ): string {
        switch (format) {
            case ExportFormat.JSON:
                return ExportKeyfileService.toJSON(transactions);
            case ExportFormat.CSV:
                return ExportKeyfileService.transactionsToCsv(transactions);
        }
    }
}
