import { SIGNERS_DATA_KEY } from "@domains/SignersStorageRepository";
import { ACCOUNTS_DATA_KEY } from "@domains/AccountsStorageRepository";
import { TRANSACTION_RESERVATIONS_DATA_KEY } from "@domains/TransactionReservationsStorageRepository";
import { CUSTOM_NETWORKS_DATA_KEY } from "@domains/CustomNetworksStorageRepository";
import { INSENSITIVE_CACHE_TABLE_KEY } from "@domains/InsensitiveCacheStorageRepository";
import {
    STORAGE_METADATA_DATA_KEY,
    STORAGE_SCHEMA_RECORD_ID,
    StorageMetadataStorageRepository,
} from "@domains/StorageMetadataStorageRepository";
import {
    PersistedStorageImportInterruptedError,
    StorageOperation,
    StorageOperationError,
} from "@domains/CustomError";
import type {
    IStorageOperationOptions,
    ITableRecord,
    ITableService,
} from "@domains/TableService";
import {
    IStorageFabricOptions,
    persistedStorageFabric,
    runtimeStorageFabric,
    storageAccessFabric,
} from "@fabrics/storage";
import StorageManager from "@services/StorageManager";
import InsensitiveCacheStorageManager from "@services/InsensitiveCacheStorageManager";
import StorageMigrationRunner from "@services/StorageMigrationRunner";
import StorageAccessGuard from "@services/StorageAccessGuard";
import type { IPersistedStorageTableNames } from "@utils/validators";

export const PERSISTED_STORAGE_TABLES: IPersistedStorageTableNames = {
    signers: SIGNERS_DATA_KEY,
    accounts: ACCOUNTS_DATA_KEY,
    transactionReservations: TRANSACTION_RESERVATIONS_DATA_KEY,
    customNetworks: CUSTOM_NETWORKS_DATA_KEY,
    insensitiveCache: INSENSITIVE_CACHE_TABLE_KEY,
};

const MIGRATABLE_TABLES: string[] = Object.values(PERSISTED_STORAGE_TABLES);

export const clearPersistedStorageTables = async (
    storage: ITableService<ITableRecord>,
): Promise<void> => {
    const tableNames: string[] = await storage.getTableNames();

    for (const tableName of tableNames) {
        if (
            tableName !== STORAGE_METADATA_DATA_KEY &&
            !MIGRATABLE_TABLES.includes(tableName) &&
            (await storage.getAll(tableName)).length
        ) {
            throw new StorageOperationError(
                StorageOperation.CLEAR_DATABASE,
                tableName,
                "an unrecognized table still holds records",
            );
        }
    }

    // In NodeStorage this also checks that the metadata file is readable.
    const hasMetadata: boolean = await storage.tableExists(STORAGE_METADATA_DATA_KEY);

    for (const tableName of tableNames) {
        if (MIGRATABLE_TABLES.includes(tableName)) {
            await storage.clearTable(tableName);
        }
    }

    if (hasMetadata) {
        await storage.delete(
            STORAGE_METADATA_DATA_KEY,
            STORAGE_SCHEMA_RECORD_ID,
        );
    }
};

export interface IStorageBootstrapOptions extends IStorageOperationOptions {
    storageOptions?: IStorageFabricOptions;
    withInsensitiveCacheStorage?: boolean;
}

class StorageBootstrap {
    private static createMigrationRunner = (): StorageMigrationRunner => {
        const metadataRepository: StorageMetadataStorageRepository =
            StorageMetadataStorageRepository.getInstance();

        return new StorageMigrationRunner({
            storage: metadataRepository.getRawDB(),
            metadataRepository,
            tables: MIGRATABLE_TABLES,
        });
    };

    private static async initialize({
        storageOptions,
        storage,
        withInsensitiveCacheStorage,
    }: IStorageBootstrapOptions & {
        storage: ITableService<ITableRecord>;
    }): Promise<void> {
        const metadataRepository: StorageMetadataStorageRepository =
            StorageMetadataStorageRepository.getInstance(storageOptions);

        await metadataRepository.initialize();

        if (await metadataRepository.isImportInProgress()) {
            throw new PersistedStorageImportInterruptedError();
        }

        const runner: StorageMigrationRunner =
            StorageBootstrap.createMigrationRunner();

        await runner.assertCompatible();

        await StorageManager.init(storageOptions);

        if (withInsensitiveCacheStorage) {
            await InsensitiveCacheStorageManager.init({ storage });
        }

        await runner.run();
    }

    public static async init(
        options: IStorageBootstrapOptions = {},
    ): Promise<void> {
        const selectedStorage = runtimeStorageFabric(options.storageOptions);
        const storage = options.storage ?? selectedStorage;

        if (storage !== selectedStorage) {
            throw new StorageOperationError(
                StorageOperation.OPEN_DATABASE,
                "storage",
                "the supplied driver does not match the storage options",
            );
        }

        await StorageAccessGuard.runShared(
            () => StorageBootstrap.initialize({ ...options, storage }),
            storageAccessFabric(storage),
        );
    }

    public static clear = async (
        storageOptions?: IStorageFabricOptions,
    ): Promise<void> => {
        const storage = persistedStorageFabric(
            StorageOperation.CLEAR_DATABASE,
            storageOptions,
        );

        await StorageAccessGuard.runExclusive(
            async () => {
                await storage.init();

                await clearPersistedStorageTables(storage);
            },
            storageAccessFabric(storage),
        );
    };

    public static close = (): void => {
        StorageMetadataStorageRepository.getInstance().close();
    };
}

export default StorageBootstrap;
