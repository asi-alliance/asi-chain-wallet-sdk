import Wallet from "@domains/Wallet";
import SecretsProvider from "@domains/SecretsProvider";
import Signer, { ISignerRecord, WalletTypes } from "@domains/Signer";
import Account, { IAccountRecord } from "@domains/Account";
import type { ISignerStorageRecord } from "@domains/SignersStorageRepository";
import type { IAccountStorageRecord } from "@domains/AccountsStorageRepository";
import {
    INetworkRecordInput,
    IPersistedNetworkRecord,
    NetworkId,
} from "@domains/Network";
import { EncryptedData } from "@services/Crypto";
import type { ITransactionReservationsStorageRecord } from "@domains/TransactionReservationsStorageRepository";
import type { IStorageOperationOptions } from "@domains/TableService";
import { IStorageFabricOptions, runtimeStorageFabric } from "@fabrics/storage";
import StorageRepositoryRegistry, {
    StorageRepositoryKey,
} from "@services/StorageRepositoryRegistry";
import { isPersistedNetworkRecord } from "@utils/guards";

export interface ISaveSignerToStorageOptions {
    id: string;
    type: WalletTypes;
    signer: Signer;
    nextDerivationIndex?: number;
}

export interface ISaveAccountToStorageOptions {
    id: string;
    account: Account;
    signerId: string;
}

export interface ISaveWalletToStorageOptions {
    signerId: string;
    wallet: Wallet;
}

export interface IGetWalletFromStorageOptions {
    signerId: string;
    passwordProvider: SecretsProvider;
}

export interface IWalletStorageData {
    signer: ISignerStorageRecord;
    accounts: IAccountRecord[];
}

export interface ISaveTransactionReservationsOptions {
    id: string;
    networkId: NetworkId;
    signerId: string;
    encryptedData: EncryptedData;
}

export interface IStorageManagerInitOptions
    extends IStorageFabricOptions, IStorageOperationOptions {}

class StorageManager {
    public static init = async (
        options?: IStorageManagerInitOptions,
    ): Promise<void> => {
        const storage = options?.storage;

        if (storage === undefined) {
            runtimeStorageFabric(options);
        }

        await StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.SIGNERS,
            storage,
            options,
        ).initialize();
        await StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.ACCOUNTS,
            storage,
            options,
        ).initialize();
        await StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.TRANSACTION_RESERVATIONS,
            storage,
            options,
        ).initialize();
        await StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.CUSTOM_NETWORKS,
            storage,
            options,
        ).initialize();
    };

    public static saveSigner = async (
        { id, type, signer, nextDerivationIndex }: ISaveSignerToStorageOptions,
        options?: IStorageOperationOptions,
    ): Promise<void> => {
        const repository = StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.SIGNERS,
            options?.storage,
        );
        await repository.saveSigner(
            id,
            type,
            signer.getEncryptedSecret(),
            signer.getEncryptedDataKey(),
            signer.getFingerprint(),
            nextDerivationIndex,
        );
    };

    public static saveSigners = async (
        signersOptions: ISaveSignerToStorageOptions[],
        options?: IStorageOperationOptions,
    ): Promise<void[]> => {
        return Promise.all(
            signersOptions.map((signerOption: ISaveSignerToStorageOptions) =>
                StorageManager.saveSigner(signerOption, options),
            ),
        );
    };

    public static getSigner = async (
        id: string,
        options?: IStorageOperationOptions,
    ): Promise<ISignerRecord> => {
        const repository = StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.SIGNERS,
            options?.storage,
        );
        const signerStorageRecord: ISignerStorageRecord | null =
            await repository.getSigner(id);

        if (!signerStorageRecord) {
            throw new Error("Signer with this id not found");
        }

        return {
            id: signerStorageRecord.id,
            type: signerStorageRecord.type,
            encryptedData: signerStorageRecord.encryptedData,
            encryptedDataKey: signerStorageRecord.encryptedDataKey,
            fingerprint: signerStorageRecord.fingerprint,
            ...(signerStorageRecord.nextDerivationIndex !== undefined
                ? {
                      nextDerivationIndex:
                          signerStorageRecord.nextDerivationIndex,
                  }
                : {}),
        };
    };

    public static getSigners = async (
        options?: IStorageOperationOptions,
    ): Promise<ISignerStorageRecord[]> => {
        const repository = StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.SIGNERS,
            options?.storage,
        );
        return repository.getAllSigners();
    };

    public static findSignerByFingerprint = async (
        fingerprint: string,
        options?: IStorageOperationOptions,
    ): Promise<ISignerStorageRecord | null> => {
        const repository = StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.SIGNERS,
            options?.storage,
        );
        return repository.findSignerByFingerprint(fingerprint);
    };

    public static updateSigner = async (
        id: string,
        updates: Partial<ISignerStorageRecord>,
        options?: IStorageOperationOptions,
    ): Promise<void> => {
        const repository = StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.SIGNERS,
            options?.storage,
        );
        await repository.updateSigner(id, updates);
    };

    public static deleteSigner = async (
        id: string,
        options?: IStorageOperationOptions,
    ): Promise<void> => {
        const repository = StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.SIGNERS,
            options?.storage,
        );
        await repository.deleteSigner(id);
    };

    public static deleteMultipleSigners = async (
        ids: string[],
        options?: IStorageOperationOptions,
    ): Promise<void> => {
        const repository = StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.SIGNERS,
            options?.storage,
        );
        await repository.deleteMultipleSigners(ids);
    };

    public static saveAccount = async (
        { id, account, signerId }: ISaveAccountToStorageOptions,
        options?: IStorageOperationOptions,
    ): Promise<void> => {
        const repository = StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.ACCOUNTS,
            options?.storage,
        );
        await repository.saveAccount(
            id,
            signerId,
            account.getName(),
            account.getIndex(),
            account.getFingerprint(),
        );
    };

    public static saveAccounts = async (
        accountsOptions: ISaveAccountToStorageOptions[],
        options?: IStorageOperationOptions,
    ): Promise<void> => {
        const records: IAccountStorageRecord[] = accountsOptions.map(
            ({ id, account, signerId }) => ({
                id,
                signerId,
                name: account.getName(),
                index: account.getIndex(),
                fingerprint: account.getFingerprint(),
                ...(account.isHidden() ? { hidden: true } : {}),
                createdAt: Date.now(),
            }),
        );

        const repository = StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.ACCOUNTS,
            options?.storage,
        );
        await repository.saveAccounts(records);
    };

    public static getAccount = async (
        id: string,
        options?: IStorageOperationOptions,
    ): Promise<IAccountRecord> => {
        const repository = StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.ACCOUNTS,
            options?.storage,
        );
        const accountStorageRecord: IAccountStorageRecord | null =
            await repository.getAccount(id);

        if (!accountStorageRecord) {
            throw new Error("Account with this id not found");
        }

        return accountStorageRecord;
    };

    public static getAccounts = async (
        options?: IStorageOperationOptions,
    ): Promise<IAccountStorageRecord[]> => {
        const repository = StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.ACCOUNTS,
            options?.storage,
        );
        return repository.getAllAccounts();
    };

    public static getAccountsBySignerId = async (
        signerId: string,
        options?: IStorageOperationOptions,
    ): Promise<IAccountStorageRecord[]> => {
        const repository = StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.ACCOUNTS,
            options?.storage,
        );
        return repository.getAccountsBySignerId(signerId);
    };

    public static findAccountByFingerprint = async (
        fingerprint: string,
        options?: IStorageOperationOptions,
    ): Promise<IAccountStorageRecord | null> => {
        const repository = StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.ACCOUNTS,
            options?.storage,
        );
        return repository.findAccountByFingerprint(fingerprint);
    };

    public static updateAccount = async (
        id: string,
        updates: Partial<IAccountRecord>,
        options?: IStorageOperationOptions,
    ): Promise<void> => {
        const repository = StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.ACCOUNTS,
            options?.storage,
        );
        await repository.updateAccount(id, updates);
    };

    public static deleteAccount = async (
        id: string,
        options?: IStorageOperationOptions,
    ): Promise<void> => {
        const repository = StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.ACCOUNTS,
            options?.storage,
        );
        await repository.deleteAccount(id);
    };

    public static deleteMultipleAccounts = async (
        ids: string[],
        options?: IStorageOperationOptions,
    ): Promise<void> => {
        const repository = StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.ACCOUNTS,
            options?.storage,
        );
        await repository.deleteMultipleAccounts(ids);
    };

    public static saveWallet = async (
        { signerId, wallet }: ISaveWalletToStorageOptions,
        options?: IStorageOperationOptions,
    ): Promise<void> => {
        const signer: Signer = wallet.getSigner();

        await StorageManager.saveSigner(
            {
                id: signerId,
                type: wallet.getType(),
                signer,
                nextDerivationIndex:
                    wallet.getNextDerivationIndex() ?? undefined,
            },
            options,
        );

        await StorageManager.saveAccounts(
            [...wallet.getAccounts(), ...wallet.getHiddenAccounts()].map(
                (account: Account) => ({
                    id: account.getId(),
                    account,
                    signerId,
                }),
            ),
            options,
        );
    };

    public static saveWallets = async (
        walletsOptions: ISaveWalletToStorageOptions[],
        options?: IStorageOperationOptions,
    ): Promise<void[]> => {
        return Promise.all(
            walletsOptions.map((walletOption: ISaveWalletToStorageOptions) =>
                StorageManager.saveWallet(walletOption, options),
            ),
        );
    };

    public static getWallet = async (
        { signerId, passwordProvider }: IGetWalletFromStorageOptions,
        options?: IStorageOperationOptions,
    ): Promise<Wallet> => {
        const signerRecord: ISignerRecord =
            await StorageManager.getSigner(signerId, options);

        const accountRecords: IAccountRecord[] =
            await StorageManager.getAccountsBySignerId(signerId, options);

        return Wallet.restore(
            { signerRecord, accountRecords },
            passwordProvider,
        );
    };

    public static getWallets = async (
        options?: IStorageOperationOptions,
    ): Promise<IWalletStorageData[]> => {
        const signerRecords: ISignerStorageRecord[] =
            await StorageManager.getSigners(options);

        const accountRecords: IAccountRecord[] =
            await StorageManager.getAccounts(options);

        return signerRecords.map((signerRecord: ISignerStorageRecord) => ({
            signer: signerRecord,
            accounts: accountRecords.filter(
                (accountRecord: IAccountRecord) =>
                    accountRecord.signerId === signerRecord.id,
            ),
        }));
    };

    public static saveTransactionReservation = async (
        {
            id,
            networkId,
            signerId,
            encryptedData,
        }: ISaveTransactionReservationsOptions,
        options?: IStorageOperationOptions,
    ): Promise<void> => {
        const repository = StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.TRANSACTION_RESERVATIONS,
            options?.storage,
        );
        await repository.saveTransactionReservation(
            id,
            networkId,
            signerId,
            encryptedData,
        );
    };

    public static getTransactionReservationsBySignerId = async (
        signerId: string,
        options?: IStorageOperationOptions,
    ): Promise<ITransactionReservationsStorageRecord[]> => {
        const repository = StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.TRANSACTION_RESERVATIONS,
            options?.storage,
        );
        return repository.getTransactionReservationsBySignerId(signerId);
    };

    public static deleteTransactionReservationsBySignerId = async (
        signerId: string,
        options?: IStorageOperationOptions,
    ): Promise<void> => {
        const repository = StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.TRANSACTION_RESERVATIONS,
            options?.storage,
        );
        await repository.deleteTransactionReservationsBySignerId(signerId);
    };

    public static updateTransactionReservation = async (
        id: string,
        updates: Partial<ITransactionReservationsStorageRecord>,
        options?: IStorageOperationOptions,
    ): Promise<void> => {
        const repository = StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.TRANSACTION_RESERVATIONS,
            options?.storage,
        );
        await repository.updateTransactionReservation(id, updates);
    };

    public static deleteTransactionReservation = async (
        id: string,
        options?: IStorageOperationOptions,
    ): Promise<void> => {
        const repository = StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.TRANSACTION_RESERVATIONS,
            options?.storage,
        );
        await repository.deleteTransactionReservation(id);
    };

    public static deleteMultipleTransactionReservations = async (
        ids: string[],
        options?: IStorageOperationOptions,
    ): Promise<void> => {
        const repository = StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.TRANSACTION_RESERVATIONS,
            options?.storage,
        );
        await repository.deleteMultipleTransactionReservations(ids);
    };

    public static getCustomNetworks = async (
        options?: IStorageOperationOptions,
    ): Promise<IPersistedNetworkRecord[]> => {
        const repository = StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.CUSTOM_NETWORKS,
            options?.storage,
        );
        const records: unknown[] = await repository.getAllCustomNetworks();
        const networks: IPersistedNetworkRecord[] = [];

        for (const record of records) {
            if (!isPersistedNetworkRecord(record)) {
                console.warn(
                    "StorageManager: Skipped malformed stored network record",
                );
                continue;
            }

            const { id, name, config }: IPersistedNetworkRecord = record;
            networks.push({ id, name, config });
        }

        return networks;
    };

    public static saveCustomNetwork = async (
        network: INetworkRecordInput,
        options?: IStorageOperationOptions,
    ): Promise<void> => {
        const repository = StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.CUSTOM_NETWORKS,
            options?.storage,
        );
        await repository.saveCustomNetwork(
            network.id,
            network.name,
            network.config,
        );
    };

    public static updateCustomNetwork = async (
        network: INetworkRecordInput,
        options?: IStorageOperationOptions,
    ): Promise<void> => {
        const repository = StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.CUSTOM_NETWORKS,
            options?.storage,
        );
        await repository.updateCustomNetwork(network.id, {
            name: network.name,
            config: network.config,
            updatedAt: Date.now(),
        });
    };

    public static deleteCustomNetwork = async (
        id: NetworkId,
        options?: IStorageOperationOptions,
    ): Promise<void> => {
        const repository = StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.CUSTOM_NETWORKS,
            options?.storage,
        );
        await repository.deleteCustomNetwork(id);
    };

    public static clear = async (
        options?: IStorageOperationOptions,
    ): Promise<void> => {
        const storage = options?.storage;

        await StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.SIGNERS,
            storage,
        ).clearAllData();
        await StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.ACCOUNTS,
            storage,
        ).clearAllData();
        await StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.TRANSACTION_RESERVATIONS,
            storage,
        ).clearAllData();
        await StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.CUSTOM_NETWORKS,
            storage,
        ).clearAllData();
    };

    public static close = (options?: IStorageOperationOptions): void => {
        const storage = options?.storage;

        if (storage !== undefined) {
            const repositories =
                StorageRepositoryRegistry.findForStorage(storage);

            repositories?.[StorageRepositoryKey.SIGNERS]?.close();
            repositories?.[StorageRepositoryKey.ACCOUNTS]?.close();
            repositories?.[StorageRepositoryKey.TRANSACTION_RESERVATIONS]?.close();
            repositories?.[StorageRepositoryKey.CUSTOM_NETWORKS]?.close();
            return;
        }

        StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.SIGNERS,
        ).close();
        StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.ACCOUNTS,
        ).close();
        StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.TRANSACTION_RESERVATIONS,
        ).close();
        StorageRepositoryRegistry.getRepository(
            StorageRepositoryKey.CUSTOM_NETWORKS,
        ).close();
    };
}

export default StorageManager;
