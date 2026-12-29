import { ITableRecord, ITableService } from "@domains/TableService";
import {
    STORAGE_METADATA_DATA_KEY,
    StorageMetadataStorageRepository,
} from "@domains/StorageMetadataStorageRepository";
import {
    CorruptedDataError,
    InvalidPasswordError,
    PersistedStorageImportError,
    PersistedStorageImportRejectedError,
    PersistedStorageImportRejection,
    StorageBusyError,
    StorageOperation,
    UnknownErrorReason,
    UnsupportedEncryptionVersionError,
} from "@domains/CustomError";
import SecretsProvider from "@domains/SecretsProvider";
import {
    IStorageFabricOptions,
    persistedStorageFabric,
    storageAccessFabric,
} from "@fabrics/storage";
import CryptoService from "@services/Crypto";
import {
    IPersistedStorageDump,
    IPersistedStorageDumpContent,
    TPersistedStorageTables,
} from "@services/ExportPersistedStorageService";
import {
    clearPersistedStorageTables,
    PERSISTED_STORAGE_TABLES,
} from "@services/StorageBootstrap";
import SerialOperationQueue from "@services/SerialOperationQueue";
import StorageAccessGuard from "@services/StorageAccessGuard";
import StorageMetadataRepositoryRegistry from "@services/StorageMetadataRepositoryRegistry";
import {
    getErrorMessage,
    TPersistedStorageDumpValidation,
    validatePersistedStorageDump,
    validatePersistedStorageDumpContent,
} from "@utils/index";

export default class ImportPersistedStorageService {
    private static readonly importQueues = new WeakMap<
        ITableService<ITableRecord>,
        SerialOperationQueue
    >();

    private static getImportQueue(
        storage: ITableService<ITableRecord>,
    ): SerialOperationQueue {
        const queues = ImportPersistedStorageService.importQueues;
        let queue = queues.get(storage);

        if (!queue) {
            queue = new SerialOperationQueue();
            queues.set(storage, queue);
        }

        return queue;
    }

    public static fromJSON(source: string): unknown {
        try {
            return JSON.parse(source);
        } catch {
            throw new PersistedStorageImportRejectedError(
                PersistedStorageImportRejection.INVALID_FORMAT,
                "Dump is not a valid JSON",
            );
        }
    }

    public static parsePersistedStorageDump(
        source: unknown,
    ): IPersistedStorageDump {
        const dumpSource: unknown =
            typeof source === "string"
                ? ImportPersistedStorageService.fromJSON(source)
                : source;

        const validation: TPersistedStorageDumpValidation =
            validatePersistedStorageDump(dumpSource);

        if (!validation.isValid) {
            throw new PersistedStorageImportRejectedError(
                validation.rejection,
                validation.error,
            );
        }

        return dumpSource as IPersistedStorageDump;
    }

    private static async decryptTablesSource(
        dump: IPersistedStorageDump,
        passwordProvider: SecretsProvider,
    ): Promise<string> {
        try {
            return await CryptoService.decryptWithPassword(
                dump.encryptedTables,
                passwordProvider.getSecret().password,
            );
        } catch (error: unknown) {
            if (error instanceof InvalidPasswordError) {
                throw new PersistedStorageImportRejectedError(
                    PersistedStorageImportRejection.INVALID_PASSWORD,
                    "The backup password does not match the dump",
                );
            }

            if (
                error instanceof CorruptedDataError ||
                error instanceof UnsupportedEncryptionVersionError
            ) {
                throw new PersistedStorageImportRejectedError(
                    PersistedStorageImportRejection.INVALID_FORMAT,
                    `Dump tables cannot be decrypted: ${error.message}`,
                );
            }

            throw new PersistedStorageImportError(
                getErrorMessage(error, UnknownErrorReason.CRYPTO),
                error,
                [],
            );
        }
    }

    public static async decryptPersistedStorageTables(
        dump: IPersistedStorageDump,
        passwordProvider: SecretsProvider,
    ): Promise<TPersistedStorageTables> {
        const contentSource: unknown = ImportPersistedStorageService.fromJSON(
            await ImportPersistedStorageService.decryptTablesSource(
                dump,
                passwordProvider,
            ),
        );

        const validation: TPersistedStorageDumpValidation =
            validatePersistedStorageDumpContent(
                contentSource,
                dump,
                PERSISTED_STORAGE_TABLES,
            );

        if (!validation.isValid) {
            throw new PersistedStorageImportRejectedError(
                validation.rejection,
                validation.error,
            );
        }

        return (contentSource as IPersistedStorageDumpContent).tables;
    }

    private static async assertStorageIsEmpty(
        storage: ITableService<ITableRecord>,
    ): Promise<void> {
        for (const tableName of await storage.getTableNames()) {
            if (
                tableName !== STORAGE_METADATA_DATA_KEY &&
                (await storage.getAll(tableName)).length
            ) {
                throw new PersistedStorageImportRejectedError(
                    PersistedStorageImportRejection.STORAGE_NOT_EMPTY,
                    `Table ${tableName} already holds records`,
                );
            }
        }
    }

    private static async writeTables(
        storage: ITableService<ITableRecord>,
        tables: TPersistedStorageTables,
        writtenIdsByTable: Map<string, string[]>,
    ): Promise<void> {
        const registeredTables = new Set(await storage.getTableNames());

        for (const [tableName, records] of Object.entries(tables)) {
            if (
                !registeredTables.has(tableName) ||
                !(await storage.tableExists(tableName))
            ) {
                await storage.createTable(tableName, "id");
            }

            await storage.insertMany(tableName, records);

            if (records.length) {
                writtenIdsByTable.set(
                    tableName,
                    records.map((record: ITableRecord) => record.id),
                );
            }
        }
    }

    private static async removeImportedRecords(
        storage: ITableService<ITableRecord>,
        writtenIdsByTable: Map<string, string[]>,
    ): Promise<string[]> {
        const failures: string[] = [];

        for (const [tableName, ids] of writtenIdsByTable) {
            try {
                if (await storage.tableExists(tableName)) {
                    await storage.deleteMany(tableName, ids);
                }
            } catch (error: unknown) {
                failures.push(
                    `removing imported ${tableName} records: ${getErrorMessage(
                        error,
                        UnknownErrorReason.STORAGE,
                    )}`,
                );
            }
        }

        return failures;
    }

    private static async rollbackImport(
        storage: ITableService<ITableRecord>,
        writtenIdsByTable: Map<string, string[]>,
        metadataRepository: StorageMetadataStorageRepository,
    ): Promise<string[]> {
        const failures: string[] =
            await ImportPersistedStorageService.removeImportedRecords(
                storage,
                writtenIdsByTable,
            );

        if (failures.length) {
            return failures;
        }

        try {
            await metadataRepository.clearImportInProgress();
        } catch (error: unknown) {
            failures.push(
                `clearing the unfinished import mark: ${getErrorMessage(
                    error,
                    UnknownErrorReason.STORAGE,
                )}`,
            );
        }

        return failures;
    }

    private static async runImportStep(
        step: () => Promise<void>,
        rollback: () => Promise<string[]>,
    ): Promise<void> {
        try {
            await step();
        } catch (error: unknown) {
            if (error instanceof PersistedStorageImportRejectedError) {
                throw error;
            }

            throw new PersistedStorageImportError(
                getErrorMessage(error, UnknownErrorReason.STORAGE),
                error,
                await rollback(),
            );
        }
    }

    private static async restoreStorage(
        storage: ITableService<ITableRecord>,
        metadataRepository: StorageMetadataStorageRepository,
        tables: TPersistedStorageTables,
        schemaVersion: number,
    ): Promise<void> {
        await ImportPersistedStorageService.runImportStep(
            async () => {
                await storage.init();

                if (await metadataRepository.isImportInProgress()) {
                    await clearPersistedStorageTables(storage);
                }

                await ImportPersistedStorageService.assertStorageIsEmpty(storage);
            },
            async () => [],
        );

        const writtenIdsByTable: Map<string, string[]> = new Map();

        await ImportPersistedStorageService.runImportStep(
            async () => {
                await metadataRepository.markImportInProgress();

                await ImportPersistedStorageService.writeTables(
                    storage,
                    tables,
                    writtenIdsByTable,
                );

                await metadataRepository.restoreVersion(schemaVersion);
            },
            () =>
                ImportPersistedStorageService.rollbackImport(
                    storage,
                    writtenIdsByTable,
                    metadataRepository,
                ),
        );
    }

    public static async importPersistedStorage(
        source: unknown,
        passwordProvider: SecretsProvider,
        options?: IStorageFabricOptions,
    ): Promise<void> {
        const dump: IPersistedStorageDump =
            ImportPersistedStorageService.parsePersistedStorageDump(source);

        const tables: TPersistedStorageTables =
            await ImportPersistedStorageService.decryptPersistedStorageTables(
                dump,
                passwordProvider,
            );

        const storage = persistedStorageFabric(
            StorageOperation.OPEN_DATABASE,
            options,
        );

        const metadataRepository =
            StorageMetadataRepositoryRegistry.forStorage(storage);

        let restoreStarted: boolean = false;

        try {
            await ImportPersistedStorageService.getImportQueue(storage).run(() =>
                StorageAccessGuard.runExclusive(
                    () => {
                        restoreStarted = true;

                        return ImportPersistedStorageService.restoreStorage(
                            storage,
                            metadataRepository,
                            tables,
                            dump.schemaVersion,
                        );
                    },
                    storageAccessFabric(storage),
                ),
            );
        } catch (error: unknown) {
            if (restoreStarted || error instanceof StorageBusyError) {
                throw error;
            }

            throw new PersistedStorageImportError(
                getErrorMessage(error, UnknownErrorReason.STORAGE),
                error,
                [],
            );
        }
    }
}
