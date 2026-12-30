import storage, { LocalStorage } from "node-persist";
import { resolve } from "path";
import { ITableRecord, ITableService } from "@domains/TableService";
import { createMissingTableError } from "@utils/decorators";
import { DEFAULT_NODE_STORAGE_DIR } from "@config/index";
import DirectoryReadWriteLock from "@services/DirectoryReadWriteLock";
import type { IStorageAccessScope } from "@services/StorageAccessGuard";

const TABLES_FOLDER_KEY: string = "__tables__";
const TABLES_KEY_PREFIX: string = "table";

export default class NodeStorage
    implements ITableService<ITableRecord>, IStorageAccessScope
{
    private static readonly instances = new Map<string, NodeStorage>();

    private readonly storageDir: string;
    private readonly directoryLock: DirectoryReadWriteLock;
    private storageInterface: LocalStorage | null = null;
    private pendingInit: Promise<LocalStorage> | null = null;

    public constructor(storageDir: string = DEFAULT_NODE_STORAGE_DIR) {
        this.storageDir = resolve(storageDir);
        this.directoryLock = new DirectoryReadWriteLock(this.storageDir);
    }

    public static getInstance(
        storageDir: string = DEFAULT_NODE_STORAGE_DIR,
    ): NodeStorage {
        const directory = resolve(storageDir);
        let instance = NodeStorage.instances.get(directory);

        if (!instance) {
            instance = new NodeStorage(directory);
            NodeStorage.instances.set(directory, instance);
        }

        return instance;
    }

    public getAccessScopeKey(): string {
        return this.storageDir;
    }

    public usesDirectory(storageDir: string): boolean {
        return this.storageDir === resolve(storageDir);
    }

    public runSharedAccess<T>(
        operation: () => Promise<T>,
        wait: boolean = false,
    ): Promise<T> {
        return this.directoryLock.runShared(operation, wait);
    }

    public runExclusiveAccess<T>(
        operation: () => Promise<T>,
        wait: boolean = false,
    ): Promise<T> {
        return this.directoryLock.runExclusive(operation, wait);
    }

    private async initialize(): Promise<LocalStorage> {
        const storageInterface: LocalStorage = storage.create({
            dir: this.storageDir,
            writeQueue: false,
            expiredInterval: 0,
        });

        await storageInterface.init();

        return storageInterface;
    }

    private finishInitialization(
        pendingInit: Promise<LocalStorage>,
        storageInterface?: LocalStorage,
    ): void {
        if (this.pendingInit !== pendingInit) {
            return;
        }

        this.storageInterface = storageInterface ?? null;
        this.pendingInit = null;
    }

    private startInitialization(): Promise<LocalStorage> {
        const pendingInit: Promise<LocalStorage> = this.initialize().then(
            (storageInterface) => {
                this.finishInitialization(pendingInit, storageInterface);

                return storageInterface;
            },
            (error: unknown) => {
                this.finishInitialization(pendingInit);

                throw error;
            },
        );
        this.pendingInit = pendingInit;

        return pendingInit;
    }

    private getStorageInterface(): Promise<LocalStorage> {
        if (this.storageInterface) {
            return Promise.resolve(this.storageInterface);
        }

        if (this.pendingInit) {
            return this.pendingInit;
        }

        return this.startInitialization();
    }

    public async init(): Promise<void> {
        await this.runSharedAccess(
            async () => {
                await this.getStorageInterface();
            },
            true,
        );
    }

    private getTableKey(tableName: string): string {
        if (typeof tableName !== "string") {
            throw new TypeError("Table name must be a string");
        }

        return `${TABLES_KEY_PREFIX}:${tableName}`;
    }

    private async readTable(
        tableName: string,
    ): Promise<Record<string, ITableRecord> | undefined> {
        const storageInterface: LocalStorage = await this.getStorageInterface();

        return storageInterface.getItem(this.getTableKey(tableName));
    }

    private async getTable(
        tableName: string,
    ): Promise<Record<string, ITableRecord>> {
        const table: Record<string, ITableRecord> | undefined =
            await this.readTable(tableName);

        if (!table) {
            throw createMissingTableError(tableName);
        }

        return table;
    }

    private async saveTable(
        tableName: string,
        table: Record<string, ITableRecord>,
    ): Promise<void> {
        const storageInterface: LocalStorage = await this.getStorageInterface();

        await storageInterface.setItem(this.getTableKey(tableName), table);
    }

    private async readTableNames(): Promise<string[]> {
        const storageInterface: LocalStorage = await this.getStorageInterface();

        return (await storageInterface.getItem(TABLES_FOLDER_KEY)) ?? [];
    }

    private readFromTable<T>(
        tableName: string,
        read: (table: Record<string, ITableRecord>) => T,
    ): Promise<T> {
        return this.directoryLock.runKeyedShared(
            this.getTableKey(tableName),
            async () => read(await this.getTable(tableName)),
        );
    }

    private modifyTable(
        tableName: string,
        modify: (
            table: Record<string, ITableRecord>,
        ) => Record<string, ITableRecord>,
    ): Promise<void> {
        return this.directoryLock.runKeyedExclusive(
            this.getTableKey(tableName),
            async () => {
                const table: Record<string, ITableRecord> =
                    await this.getTable(tableName);

                await this.saveTable(tableName, modify(table));
            },
        );
    }

    private modifyTableNames(
        modify: (tableNames: string[]) => string[],
    ): Promise<void> {
        return this.directoryLock.runKeyedExclusive(
            TABLES_FOLDER_KEY,
            async () => {
                const storageInterface: LocalStorage =
                    await this.getStorageInterface();
                const tableNames: string[] = await this.readTableNames();

                await storageInterface.setItem(
                    TABLES_FOLDER_KEY,
                    modify(tableNames),
                );
            },
        );
    }

    private async addTable(tableName: string): Promise<void> {
        if (!(await this.readTable(tableName))) {
            await this.saveTable(tableName, {});
        }

        await this.modifyTableNames((tableNames: string[]) =>
            tableNames.includes(tableName)
                ? tableNames
                : [...tableNames, tableName],
        );
    }

    async createTable(tableName: string, _keyPath: string): Promise<void> {
        await this.directoryLock.runKeyedExclusive(
            this.getTableKey(tableName),
            () => this.addTable(tableName),
        );
    }

    async insert(tableName: string, record: ITableRecord): Promise<void> {
        await this.modifyTable(tableName, (table) => {
            if (table[String(record.id)]) {
                throw new Error(`Record with id '${record.id}' already exists`);
            }

            table[String(record.id)] = {
                ...record,
                createdAt: record.createdAt ?? Date.now(),
                updatedAt: record.updatedAt ?? Date.now(),
            };

            return table;
        });
    }

    async insertMany(
        tableName: string,
        records: ITableRecord[],
    ): Promise<void> {
        await this.modifyTable(tableName, (table) => {
            for (const record of records) {
                table[String(record.id)] = {
                    ...record,
                    createdAt: record.createdAt ?? Date.now(),
                    updatedAt: record.updatedAt ?? Date.now(),
                };
            }

            return table;
        });
    }

    async getById(
        tableName: string,
        id: string | number,
    ): Promise<ITableRecord | null> {
        return this.readFromTable(
            tableName,
            (table) => table[String(id)] || null,
        );
    }

    async getAll(tableName: string): Promise<ITableRecord[]> {
        return this.readFromTable(tableName, (table) => Object.values(table));
    }

    async update(
        tableName: string,
        id: string | number,
        data: Partial<ITableRecord>,
    ): Promise<void> {
        await this.modifyTable(tableName, (table) => {
            const existing = table[String(id)];

            if (!existing) {
                throw new Error(
                    `Record with id '${id}' not found in table '${tableName}'`,
                );
            }

            table[String(id)] = {
                ...existing,
                ...data,
                id: existing.id,
                updatedAt: Date.now(),
            };

            return table;
        });
    }

    async delete(tableName: string, id: string | number): Promise<void> {
        await this.modifyTable(tableName, (table) => {
            delete table[String(id)];

            return table;
        });
    }

    async deleteMany(
        tableName: string,
        ids: (string | number)[],
    ): Promise<void> {
        await this.modifyTable(tableName, (table) => {
            for (const id of ids) {
                delete table[String(id)];
            }

            return table;
        });
    }

    public getTableNames(): Promise<string[]> {
        return this.directoryLock.runKeyedShared(TABLES_FOLDER_KEY, () =>
            this.readTableNames(),
        );
    }

    async clearTable(tableName: string): Promise<void> {
        await this.directoryLock.runKeyedExclusive(
            this.getTableKey(tableName),
            async () => {
                if (!(await this.getTableNames()).includes(tableName)) {
                    throw createMissingTableError(tableName);
                }

                await this.saveTable(tableName, {});
            },
        );
    }

    private async removeTable(tableName: string): Promise<void> {
        const storageInterface: LocalStorage = await this.getStorageInterface();

        await this.getTable(tableName);

        await storageInterface.removeItem(this.getTableKey(tableName));

        await this.modifyTableNames((tableNames: string[]) =>
            tableNames.filter((name: string) => name !== tableName),
        );
    }

    async dropTable(tableName: string): Promise<void> {
        await this.directoryLock.runKeyedExclusive(
            this.getTableKey(tableName),
            () => this.removeTable(tableName),
        );
    }

    public isInitialized(): boolean {
        return !!this.storageInterface;
    }

    public getKeys(): Promise<string[]> {
        return this.runExclusiveAccess(
            async () => {
                const storageInterface: LocalStorage =
                    await this.getStorageInterface();

                return storageInterface.keys();
            },
            true,
        );
    }

    async tableExists(tableName: string): Promise<boolean> {
        return this.directoryLock.runKeyedShared(
            this.getTableKey(tableName),
            async () => !!(await this.readTable(tableName)),
        );
    }

    async close(): Promise<void> {
        this.pendingInit = null;
        this.storageInterface = null;
    }
}
