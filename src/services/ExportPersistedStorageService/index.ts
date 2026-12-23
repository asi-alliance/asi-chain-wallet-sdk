import { ITableRecord, ITableService } from "@domains/TableService";
import {
    IStorageMetadataRecord,
    STORAGE_METADATA_DATA_KEY,
    STORAGE_SCHEMA_RECORD_ID,
} from "@domains/StorageMetadataStorageRepository";
import {
    PersistedStorageExportError,
    StorageBusyError,
    StorageOperation,
    UnknownErrorReason,
} from "@domains/CustomError";
import SecretsProvider from "@domains/SecretsProvider";
import {
    IStorageFabricOptions,
    persistedStorageFabric,
    storageAccessFabric,
} from "@fabrics/storage";
import { createPersistedStorageDump } from "@fabrics/storageDump";
import { EncryptedData } from "@services/Crypto";
import { PERSISTED_STORAGE_TABLES } from "@services/StorageBootstrap";
import StorageAccessGuard from "@services/StorageAccessGuard";
import { CURRENT_STORAGE_VERSION } from "@config/index";
import {
    getErrorMessage,
    isNonEmptyString,
    TPersistedStorageDumpValidation,
    validatePersistedStorageTables,
} from "@utils/index";

export interface IPersistedStorageInterruptedMigration {
    pendingVersion: number;
    rollbackFailed: boolean;
}

export type TPersistedStorageTables = Record<string, ITableRecord[]>;

export interface IPersistedStorageDumpHeader {
    schemaVersion: number;
    interruptedMigration: IPersistedStorageInterruptedMigration | null;
}

export interface IPersistedStorageDumpContent {
    header: IPersistedStorageDumpHeader;
    tables: TPersistedStorageTables;
}

export interface IPersistedStorageDump extends IPersistedStorageDumpHeader {
    type: string;
    version: number;
    createdAt: string;
    encryptedTables: EncryptedData;
}

export default class ExportPersistedStorageService {
    private static async readSchemaRecord(
        storage: ITableService<ITableRecord>,
    ): Promise<IStorageMetadataRecord | null> {
        if (!(await storage.tableExists(STORAGE_METADATA_DATA_KEY))) {
            return null;
        }

        return (await storage.getById(
            STORAGE_METADATA_DATA_KEY,
            STORAGE_SCHEMA_RECORD_ID,
        )) as IStorageMetadataRecord | null;
    }

    private static async readDataTables(
        storage: ITableService<ITableRecord>,
        tableNames: string[],
    ): Promise<TPersistedStorageTables> {
        const tables: TPersistedStorageTables = {};

        for (const tableName of tableNames) {
            if (tableName !== STORAGE_METADATA_DATA_KEY) {
                tables[tableName] = await storage.getAll(tableName);
            }
        }

        return tables;
    }

    private static assertTablesAreImportable(
        dump: IPersistedStorageDump,
        tables: TPersistedStorageTables,
    ): void {
        if (
            dump.schemaVersion > CURRENT_STORAGE_VERSION ||
            dump.interruptedMigration !== null
        ) {
            return;
        }

        const validation: TPersistedStorageDumpValidation =
            validatePersistedStorageTables(tables, PERSISTED_STORAGE_TABLES);

        if (!validation.isValid) {
            throw new PersistedStorageExportError(
                `the storage holds a state that cannot be imported back (${validation.error})`,
                null,
            );
        }
    }

    private static async readDump(
        passwordProvider: SecretsProvider,
        storage: ITableService<ITableRecord>,
    ): Promise<IPersistedStorageDump> {
        await storage.init();

        const tableNames: string[] = await storage.getTableNames();

        const schemaRecord: IStorageMetadataRecord | null =
            await ExportPersistedStorageService.readSchemaRecord(storage);

        if (schemaRecord?.importInProgress) {
            throw new PersistedStorageExportError(
                "the storage holds an unfinished import",
                null,
            );
        }

        const tables: TPersistedStorageTables =
            await ExportPersistedStorageService.readDataTables(
                storage,
                tableNames,
            );

        const dump: IPersistedStorageDump = await createPersistedStorageDump({
            schemaRecord,
            tables,
            passwordProvider,
        });

        ExportPersistedStorageService.assertTablesAreImportable(dump, tables);

        return dump;
    }

    public static async exportPersistedStorage(
        passwordProvider: SecretsProvider,
        options?: IStorageFabricOptions,
    ): Promise<IPersistedStorageDump> {
        if (!isNonEmptyString(passwordProvider.getSecret().password)) {
            throw new PersistedStorageExportError(
                "the backup password is empty",
                null,
            );
        }

        try {
            const storage = persistedStorageFabric(
                StorageOperation.OPEN_DATABASE,
                options,
            );

            return await StorageAccessGuard.runExclusive(
                () =>
                    ExportPersistedStorageService.readDump(
                        passwordProvider,
                        storage,
                    ),
                storageAccessFabric(storage),
            );
        } catch (error: unknown) {
            if (
                error instanceof PersistedStorageExportError ||
                error instanceof StorageBusyError
            ) {
                throw error;
            }

            throw new PersistedStorageExportError(
                getErrorMessage(error, UnknownErrorReason.STORAGE),
                error,
            );
        }
    }
}
