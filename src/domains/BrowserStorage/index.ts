import {
    EnsureDatabaseInitialized,
    EnsureTableExists,
} from "@utils/decorators";
import { ITableRecord, ITableService } from "@domains/TableService";
import {
    StorageOperation,
    StorageOperationError,
    UnknownErrorReason,
} from "@domains/CustomError";
import { getErrorMessage } from "@utils/index";
import ReadWriteLock from "@services/ReadWriteLock";
import { PERSISTED_STORAGE_LOCK_NAME } from "@config/index";

export const DEFAULT_BROWSER_STORAGE_NAME = "AppDatabase";

export default class BrowserStorage implements ITableService<ITableRecord> {
    private static readonly instances = new Map<string, BrowserStorage>();

    private readonly name: string;
    private readonly connectionLock: ReadWriteLock = new ReadWriteLock();
    private storageInterface: IDBDatabase | null = null;
    private pendingConnection: Promise<IDBDatabase> | null = null;

    public constructor(name: string = DEFAULT_BROWSER_STORAGE_NAME) {
        this.name = name;
    }

    public static getInstance(
        name: string = DEFAULT_BROWSER_STORAGE_NAME,
    ): BrowserStorage {
        let instance = BrowserStorage.instances.get(name);

        if (!instance) {
            instance = new BrowserStorage(name);
            BrowserStorage.instances.set(name, instance);
        }

        return instance;
    }

    public getStorageLockName(): string {
        return this.name === DEFAULT_BROWSER_STORAGE_NAME
            ? PERSISTED_STORAGE_LOCK_NAME
            : `${PERSISTED_STORAGE_LOCK_NAME}:${this.name}`;
    }

    private connect(open: () => Promise<IDBDatabase>): Promise<IDBDatabase> {
        this.pendingConnection = open().finally(() => {
            this.pendingConnection = null;
        });

        return this.pendingConnection;
    }

    public async init(): Promise<IDBDatabase> {
        if (this.storageInterface) {
            return this.storageInterface;
        }

        return (
            this.pendingConnection ?? this.connect(() => this.openDatabase())
        );
    }

    private attachConnection(storageInterface: IDBDatabase): IDBDatabase {
        this.storageInterface = storageInterface;

        this.storageInterface.onclose = () => {
            this.storageInterface = null;
        };

        this.storageInterface.onversionchange = () => {
            this.storageInterface?.close();
            this.storageInterface = null;
        };

        return this.storageInterface;
    }

    private openDatabase(): Promise<IDBDatabase> {
        return new Promise((resolve, reject) => {
            const openDatabaseRequest: IDBOpenDBRequest = indexedDB.open(
                this.name,
            );

            openDatabaseRequest.onsuccess = () => {
                resolve(this.attachConnection(openDatabaseRequest.result));
            };

            openDatabaseRequest.onerror = () => {
                reject(
                    new StorageOperationError(
                        StorageOperation.OPEN_DATABASE,
                        this.name,
                        getErrorMessage(
                            openDatabaseRequest.error,
                            UnknownErrorReason.STORAGE,
                        ),
                    ),
                );
            };
        });
    }

    public createTable(
        tableName: string,
        keyPath: string = "id",
    ): Promise<void> {
        return this.connectionLock.runExclusive(() =>
            this.addObjectStore(tableName, keyPath),
        );
    }

    @EnsureDatabaseInitialized
    private async addObjectStore(
        tableName: string,
        keyPath: string,
    ): Promise<void> {
        const currentVersion: number = this.storageInterface!.version;
        const newVersion: number = currentVersion + 1;

        await this.connect(async () => {
            await this.close();

            return this.openDatabaseWithNewTable(
                tableName,
                keyPath,
                newVersion,
            );
        });
    }

    private openDatabaseWithNewTable(
        tableName: string,
        keyPath: string,
        newVersion: number,
    ): Promise<IDBDatabase> {
        return new Promise((resolve, reject) => {
            const openDatabaseRequest: IDBOpenDBRequest = indexedDB.open(
                this.name,
                newVersion,
            );

            openDatabaseRequest.onupgradeneeded = (
                event: IDBVersionChangeEvent,
            ) => {
                const storage: IDBDatabase = openDatabaseRequest.result;

                if (!storage.objectStoreNames.contains(tableName)) {
                    const objectStore = storage.createObjectStore(tableName, {
                        keyPath: keyPath,
                    });

                    objectStore.createIndex("createdAt", "createdAt", {
                        unique: false,
                    });
                }
            };

            openDatabaseRequest.onsuccess = () => {
                resolve(this.attachConnection(openDatabaseRequest.result));
            };

            openDatabaseRequest.onerror = () => {
                reject(
                    new StorageOperationError(
                        StorageOperation.CREATE_TABLE,
                        tableName,
                        getErrorMessage(
                            openDatabaseRequest.error,
                            UnknownErrorReason.STORAGE,
                        ),
                    ),
                );
            };
        });
    }

    public async insert(
        tableName: string,
        record: ITableRecord,
    ): Promise<void> {
        const recordWithTimestamp = {
            ...record,
            createdAt: record.createdAt ?? Date.now(),
            updatedAt: record.updatedAt ?? Date.now(),
        };

        await this.executeTransaction(tableName, "readwrite", (store) => {
            return store.add(recordWithTimestamp);
        });
    }

    public async insertMany(
        tableName: string,
        records: ITableRecord[],
    ): Promise<void> {
        const recordsWithTimestamps = records.map((record) => ({
            ...record,
            createdAt: record.createdAt ?? Date.now(),
            updatedAt: record.updatedAt ?? Date.now(),
        }));

        await this.executeTransaction(tableName, "readwrite", (store) => {
            for (const record of recordsWithTimestamps) {
                store.add(record);
            }
        });
    }

    public async getById(
        tableName: string,
        id: string | number,
    ): Promise<ITableRecord | null> {
        const result = await this.executeTransaction(
            tableName,
            "readonly",
            (store) => {
                return store.get(id);
            },
        );

        return result || null;
    }

    public async getAll(tableName: string): Promise<ITableRecord[]> {
        const result = await this.executeTransaction(
            tableName,
            "readonly",
            (store) => {
                return store.getAll();
            },
        );

        return result || [];
    }

    public async update(
        tableName: string,
        id: string | number,
        data: Partial<ITableRecord>,
    ): Promise<void> {
        const existing = await this.executeTransaction(
            tableName,
            "readwrite",
            (store) => {
                const request: IDBRequest<ITableRecord | undefined> =
                    store.get(id);

                request.onsuccess = () => {
                    if (!request.result) {
                        return;
                    }

                    store.put({
                        ...request.result,
                        ...data,
                        id: request.result.id,
                        updatedAt: Date.now(),
                    });
                };

                return request;
            },
        );

        if (!existing) {
            throw new Error(
                `Record with id '${id}' not found in table '${tableName}'`,
            );
        }
    }

    public async delete(tableName: string, id: string | number): Promise<void> {
        await this.executeTransaction(tableName, "readwrite", (store) => {
            return store.delete(id);
        });
    }

    public async deleteMany(
        tableName: string,
        ids: (string | number)[],
    ): Promise<void> {
        await this.executeTransaction(tableName, "readwrite", (store) => {
            for (const id of ids) {
                store.delete(id);
            }
        });
    }

    public async clearTable(tableName: string): Promise<void> {
        await this.executeTransaction(tableName, "readwrite", (table) => {
            return table.clear();
        });
    }

    public dropTable(tableName: string): Promise<void> {
        return this.connectionLock.runExclusive(() =>
            this.removeObjectStore(tableName),
        );
    }

    @EnsureDatabaseInitialized
    @EnsureTableExists<BrowserStorage>((storage, tableName) =>
        storage.hasObjectStore(tableName),
    )
    private async removeObjectStore(tableName: string): Promise<void> {
        const currentVersion = this.storageInterface!.version;
        const newVersion: number = currentVersion + 1;

        await this.connect(async () => {
            await this.close();

            return this.openDatabaseWithoutTable(tableName, newVersion);
        });
    }

    private openDatabaseWithoutTable(
        tableName: string,
        newVersion: number,
    ): Promise<IDBDatabase> {
        return new Promise((resolve, reject) => {
            const openDatabaseRequest: IDBOpenDBRequest = indexedDB.open(
                this.name,
                newVersion,
            );

            openDatabaseRequest.onupgradeneeded = (event) => {
                const storageInterface: IDBDatabase =
                    openDatabaseRequest.result;

                if (storageInterface.objectStoreNames.contains(tableName)) {
                    storageInterface.deleteObjectStore(tableName);
                }
            };

            openDatabaseRequest.onsuccess = () => {
                resolve(this.attachConnection(openDatabaseRequest.result));
            };

            openDatabaseRequest.onerror = () => {
                reject(
                    new StorageOperationError(
                        StorageOperation.DROP_TABLE,
                        tableName,
                        getErrorMessage(
                            openDatabaseRequest.error,
                            UnknownErrorReason.STORAGE,
                        ),
                    ),
                );
            };
        });
    }

    public tableExists(tableName: string): Promise<boolean> {
        return this.connectionLock.runShared(async () => {
            await this.init();

            return this.hasObjectStore(tableName);
        });
    }

    private hasObjectStore(tableName: string): boolean {
        return (
            this.storageInterface?.objectStoreNames.contains(tableName) ?? false
        );
    }

    public getVersion(): number {
        return this.storageInterface?.version ?? 0;
    }

    public getDatabaseName(): string {
        return this.name;
    }

    public getTableNamesList(): string[] {
        if (!this.storageInterface) {
            return [];
        }

        return Array.from(this.storageInterface.objectStoreNames);
    }

    @EnsureDatabaseInitialized
    public async getTableNames(): Promise<string[]> {
        return this.getTableNamesList();
    }

    private executeTransaction<T>(
        tableName: string,
        mode: IDBTransactionMode,
        operation: (store: IDBObjectStore) => IDBRequest<T> | void,
    ): Promise<T> {
        return this.connectionLock.runShared(() =>
            this.runTransaction(tableName, mode, operation),
        );
    }

    @EnsureDatabaseInitialized
    @EnsureTableExists<BrowserStorage>((storage, tableName) =>
        storage.hasObjectStore(tableName),
    )
    private runTransaction<T>(
        tableName: string,
        mode: IDBTransactionMode,
        operation: (store: IDBObjectStore) => IDBRequest<T> | void,
    ): Promise<T> {
        return new Promise((resolve, reject) => {
            if (!this.storageInterface) {
                reject(new Error("Database not initialized"));
                return;
            }

            const transaction: IDBTransaction =
                this.storageInterface.transaction(tableName, mode);
            const table: IDBObjectStore = transaction.objectStore(tableName);

            const request = operation(table);

            transaction.oncomplete = () => {
                resolve(
                    (request && "result" in request
                        ? request.result
                        : undefined) as T,
                );
            };

            transaction.onerror = () => {
                reject(
                    new StorageOperationError(
                        StorageOperation.RUN_TRANSACTION,
                        tableName,
                        getErrorMessage(
                            transaction.error,
                            UnknownErrorReason.STORAGE,
                        ),
                    ),
                );
            };

            transaction.onabort = () => {
                reject(
                    new StorageOperationError(
                        StorageOperation.FINISH_TRANSACTION,
                        tableName,
                        getErrorMessage(
                            transaction.error,
                            UnknownErrorReason.STORAGE,
                        ),
                    ),
                );
            };
        });
    }

    public isInitialized(): boolean {
        return !!this.storageInterface;
    }

    public async close(): Promise<void> {
        if (!this.storageInterface) {
            return;
        }

        this.storageInterface.close();
        this.storageInterface = null;
    }
}
