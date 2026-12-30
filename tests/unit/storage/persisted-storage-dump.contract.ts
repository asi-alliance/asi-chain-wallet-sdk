import { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";

import Client from "@domains/Client";
import Wallet from "@domains/Wallet";
import Account from "@domains/Account";
import { DEFAULT_BROWSER_STORAGE_NAME } from "@domains/BrowserStorage";
import SecretsProvider from "@domains/SecretsProvider";
import { INetworkRecord } from "@domains/Network";
import { ITableRecord, ITableService } from "@domains/TableService";
import {
    STORAGE_METADATA_DATA_KEY,
    STORAGE_SCHEMA_RECORD_ID,
    StorageMetadataStorageRepository,
} from "@domains/StorageMetadataStorageRepository";
import { SIGNERS_DATA_KEY } from "@domains/SignersStorageRepository";
import { ACCOUNTS_DATA_KEY } from "@domains/AccountsStorageRepository";
import { CUSTOM_NETWORKS_DATA_KEY } from "@domains/CustomNetworksStorageRepository";
import {
    INSENSITIVE_CACHE_TABLE_KEY,
    InsensitiveCacheStorageRepository,
} from "@domains/InsensitiveCacheStorageRepository";
import {
    PersistedStorageExportError,
    PersistedStorageImportError,
    PersistedStorageImportInterruptedError,
    PersistedStorageImportRejectedError,
    PersistedStorageImportRejection,
    StorageBusyError,
    StorageMigrationFailedError,
    StorageMigrationInterruptedError,
    StorageOperationError,
    StorageVersionDowngradeError,
} from "@domains/CustomError";
import { IStorageFabricOptions, storageFabric } from "@fabrics/storage";
import ExportPersistedStorageService, {
    IPersistedStorageDump,
    IPersistedStorageDumpContent,
    TPersistedStorageTables,
} from "@services/ExportPersistedStorageService";
import CryptoService from "@services/Crypto";
import ImportPersistedStorageService from "@services/ImportPersistedStorageService";
import StorageAccessGuard from "@services/StorageAccessGuard";
import StorageManager from "@services/StorageManager";
import StorageBootstrap, {
    PERSISTED_STORAGE_TABLES,
} from "@services/StorageBootstrap";
import StorageMigrationRunner from "@services/StorageMigrationRunner";
import KeysManager from "@services/KeysManager";
import {
    BASELINE_STORAGE_VERSION,
    CURRENT_STORAGE_VERSION,
    DEFAULT_NODE_STORAGE_DIR,
    PERSISTED_STORAGE_DUMP_VERSION,
} from "@config/index";
import {
    CUSTOM_NETWORK_CONFIG,
    NETWORKS_CONFIG,
    SCALA_NETWORK,
} from "../network-flow/networks";
import { createTestSignal } from "../utils/test-signal";

const WALLET_PASSWORD: string = "wallet-password";
const BACKUP_PASSWORD: string = "backup-password";
const CUSTOM_NETWORK_NAME: string = "Custom backup network";
const ACCOUNT_NAMES: string[] = ["Imported account", "Main account", "Second account"];
const SEEDED_WALLETS_COUNT: number = 2;
const FOREIGN_SIGNER_ID: string = "foreign-signer";

const createPasswordProvider = (password: string): SecretsProvider =>
    new SecretsProvider(() => ({ password }));

const selectRejections = (
    results: PromiseSettledResult<void>[],
): PromiseRejectedResult[] =>
    results.filter(
        (result: PromiseSettledResult<void>): result is PromiseRejectedResult =>
            result.status === "rejected",
    );

interface IHeldStorageAccess {
    held: Promise<void>;
    release: () => void;
}

const holdStorageAccess = (
    run: (operation: () => Promise<void>) => Promise<void>,
): IHeldStorageAccess => {
    let release!: () => void;

    const gate: Promise<void> = new Promise<void>((resolve) => {
        release = resolve;
    });

    return { held: run(() => gate), release };
};

const isRejectedWith =
    (rejection: PersistedStorageImportRejection) =>
    (error: unknown): boolean =>
        error instanceof PersistedStorageImportRejectedError &&
        error.rejection === rejection;

export const runPersistedStorageDumpContract = (
    test: TestContext["test"],
    storageOptions: IStorageFabricOptions,
): void => {
    const storage: ITableService<ITableRecord> = storageFabric(storageOptions);

    const metadataRepository: StorageMetadataStorageRepository =
        StorageMetadataStorageRepository.getInstance(storageOptions);

    const createClient = (): Promise<Client> =>
        Client.create({
            networksConfig: NETWORKS_CONFIG,
            defaultNetwork: SCALA_NETWORK,
            storageOptions,
            flags: { withInsensitiveCacheStorage: true },
        });

    const clearTables = async (keepMetadata: boolean): Promise<void> => {
        await storage.init();

        for (const tableName of await storage.getTableNames()) {
            if (!keepMetadata || tableName !== STORAGE_METADATA_DATA_KEY) {
                await storage.clearTable(tableName);
            }
        }
    };

    const seedStorage = async (): Promise<void> => {
        await clearTables(false);

        const client: Client = await createClient();

        const hdWallet: Wallet = await client.createHDWallet(
            {
                mnemonic: client.generateMnemonic(),
                accountName: "Main account",
            },
            WALLET_PASSWORD,
        );

        await client.deriveAccount(
            hdWallet.getId(),
            "Second account",
            WALLET_PASSWORD,
        );

        await client.createPrivateKeyWallet(
            {
                privateKey: KeysManager.generateKeyPair().privateKey,
                accountName: "Imported account",
            },
            WALLET_PASSWORD,
        );

        await client.addNetwork(CUSTOM_NETWORK_NAME, CUSTOM_NETWORK_CONFIG);

        await client.close();
    };

    const exportStorage = (): Promise<IPersistedStorageDump> =>
        ExportPersistedStorageService.exportPersistedStorage(
            createPasswordProvider(BACKUP_PASSWORD),
            storageOptions,
        );

    const importStorage = (
        source: unknown,
        password: string = BACKUP_PASSWORD,
    ): Promise<void> =>
        ImportPersistedStorageService.importPersistedStorage(
            source,
            createPasswordProvider(password),
            storageOptions,
        );

    const countRecords = async (tableName: string): Promise<number> =>
        (await storage.getAll(tableName)).length;

    const readTimestamps = async (): Promise<Record<string, string[]>> => {
        const timestamps: Record<string, string[]> = {};

        for (const tableName of [
            SIGNERS_DATA_KEY,
            ACCOUNTS_DATA_KEY,
            CUSTOM_NETWORKS_DATA_KEY,
        ]) {
            timestamps[tableName] = (await storage.getAll(tableName))
                .map(
                    ({ id, createdAt, updatedAt }: ITableRecord) =>
                        `${id}:${createdAt}:${updatedAt}`,
                )
                .sort();
        }

        return timestamps;
    };

    const removeImportedAccount = async (): Promise<void> => {
        const importedAccount: ITableRecord | undefined = (
            await storage.getAll(ACCOUNTS_DATA_KEY)
        ).find(
            (account: ITableRecord) => account.name === "Imported account",
        );

        assert.ok(importedAccount);

        await storage.delete(ACCOUNTS_DATA_KEY, importedAccount.id);
    };

    test("export reads a storage that a client refuses as newer", async () => {
        await seedStorage();

        await metadataRepository.saveVersion(CURRENT_STORAGE_VERSION + 10);

        await assert.rejects(() => createClient(), StorageVersionDowngradeError);

        const dump: IPersistedStorageDump = await exportStorage();

        assert.equal(dump.schemaVersion, CURRENT_STORAGE_VERSION + 10);
        assert.equal(dump.interruptedMigration, null);
    });

    test("export reads a storage that a client refuses as interrupted", async () => {
        await seedStorage();

        await metadataRepository.markPendingMigration(
            CURRENT_STORAGE_VERSION + 1,
        );
        await metadataRepository.markRollbackFailure("restoring SIGNERS");

        await assert.rejects(
            () => createClient(),
            StorageMigrationInterruptedError,
        );

        const dump: IPersistedStorageDump = await exportStorage();

        assert.deepEqual(dump.interruptedMigration, {
            pendingVersion: CURRENT_STORAGE_VERSION + 1,
            rollbackFailed: true,
        });

        await assert.rejects(
            () => importStorage(dump),
            isRejectedWith(PersistedStorageImportRejection.INTERRUPTED_MIGRATION),
        );
    });

    test("export reads a storage after a failed and rolled back migration", async () => {
        await seedStorage();

        const runner: StorageMigrationRunner = new StorageMigrationRunner({
            storage,
            metadataRepository,
            tables: Object.values(PERSISTED_STORAGE_TABLES),
            currentVersion: CURRENT_STORAGE_VERSION + 1,
            migrations: [
                {
                    version: CURRENT_STORAGE_VERSION + 1,
                    description: "a defective migration",
                    resumable: true,
                    run: async () => {
                        throw new Error("migration defect");
                    },
                },
            ],
        });

        await assert.rejects(() => runner.run(), StorageMigrationFailedError);

        const dump: IPersistedStorageDump = await exportStorage();

        assert.equal(dump.schemaVersion, CURRENT_STORAGE_VERSION);
        assert.equal(dump.interruptedMigration, null);

        await clearTables(true);
        await importStorage(dump);

        assert.equal(await countRecords(ACCOUNTS_DATA_KEY), ACCOUNT_NAMES.length);
    });

    test("export stamps a storage without a schema version as baseline", async () => {
        await seedStorage();

        await storage.delete(STORAGE_METADATA_DATA_KEY, STORAGE_SCHEMA_RECORD_ID);

        const dump: IPersistedStorageDump = await exportStorage();

        assert.equal(dump.schemaVersion, BASELINE_STORAGE_VERSION);
    });

    test("export refuses an empty backup password", async () => {
        await seedStorage();

        await assert.rejects(
            () =>
                ExportPersistedStorageService.exportPersistedStorage(
                    createPasswordProvider("   "),
                    storageOptions,
                ),
            PersistedStorageExportError,
        );
    });

    test("export leaves no account or network metadata in plaintext", async () => {
        await seedStorage();

        const plaintextMetadata: string[] = [
            CUSTOM_NETWORK_NAME,
            ...(await storage.getAll(ACCOUNTS_DATA_KEY)).flatMap(
                (account: ITableRecord) => [account.name, account.fingerprint],
            ),
            ...(await storage.getAll(SIGNERS_DATA_KEY)).map(
                (signer: ITableRecord) => signer.fingerprint,
            ),
            ...(await storage.getAll(INSENSITIVE_CACHE_TABLE_KEY)).map(
                (record: ITableRecord) => record.address,
            ),
        ];

        const dumpJson: string = JSON.stringify(await exportStorage());

        assert.deepEqual(
            plaintextMetadata.filter((value: string) => dumpJson.includes(value)),
            [],
        );
    });

    test("import restores wallets that a new client opens", async () => {
        await seedStorage();

        const [customNetwork] = await storage.getAll(CUSTOM_NETWORKS_DATA_KEY);
        assert.ok(customNetwork);
        await storage.update(CUSTOM_NETWORKS_DATA_KEY, customNetwork.id, {
            createdAt: 0,
        });

        const signerIds: string[] = (await storage.getAll(SIGNERS_DATA_KEY)).map(
            (signer: ITableRecord) => signer.id,
        );

        const exportedTimestamps: Record<string, string[]> =
            await readTimestamps();

        const dumpJson: string = JSON.stringify(await exportStorage());

        await clearTables(false);
        await importStorage(dumpJson);

        assert.deepEqual(await readTimestamps(), exportedTimestamps);

        const client: Client = await createClient();

        try {
            const accountNames: string[] = [];

            for (const signerId of signerIds) {
                const wallet: Wallet = await client.openWallet(
                    signerId,
                    WALLET_PASSWORD,
                );

                accountNames.push(
                    ...wallet
                        .getAccounts()
                        .map((account: Account) => account.getName()),
                );
            }

            assert.deepEqual(accountNames.sort(), ACCOUNT_NAMES);
            assert.ok(
                client
                    .getNetworks()
                    .some(
                        (network: INetworkRecord) =>
                            network.name === CUSTOM_NETWORK_NAME,
                    ),
            );
            assert.equal(
                await metadataRepository.getVersion(),
                CURRENT_STORAGE_VERSION,
            );
        } finally {
            await client.close();
        }
    });

    test("import refuses a storage that already holds records", async () => {
        await seedStorage();

        const dump: IPersistedStorageDump = await exportStorage();

        await assert.rejects(
            () => importStorage(dump),
            isRejectedWith(PersistedStorageImportRejection.STORAGE_NOT_EMPTY),
        );

        assert.equal(await countRecords(ACCOUNTS_DATA_KEY), ACCOUNT_NAMES.length);
    });

    test("import refuses a wrong backup password", async () => {
        await seedStorage();

        const dump: IPersistedStorageDump = await exportStorage();

        await clearTables(true);

        await assert.rejects(
            () => importStorage(dump, "another-password"),
            isRejectedWith(PersistedStorageImportRejection.INVALID_PASSWORD),
        );

        assert.equal(await countRecords(SIGNERS_DATA_KEY), 0);
    });

    test("import refuses a newer schema before the password is checked", async () => {
        await seedStorage();

        const dump: IPersistedStorageDump = await exportStorage();

        await clearTables(true);

        await assert.rejects(
            () =>
                importStorage(
                    { ...dump, schemaVersion: CURRENT_STORAGE_VERSION + 1 },
                    "another-password",
                ),
            isRejectedWith(PersistedStorageImportRejection.NEWER_SCHEMA),
        );
    });

    test("import refuses a dump whose header differs from its encrypted copy", async () => {
        await seedStorage();

        const dump: IPersistedStorageDump = await exportStorage();

        const content: IPersistedStorageDumpContent = JSON.parse(
            await CryptoService.decryptWithPassword(
                dump.encryptedTables,
                BACKUP_PASSWORD,
            ),
        );

        const forgedDump: IPersistedStorageDump = {
            ...dump,
            encryptedTables: await CryptoService.encryptWithPassword(
                JSON.stringify({
                    ...content,
                    header: {
                        ...content.header,
                        interruptedMigration: {
                            pendingVersion: CURRENT_STORAGE_VERSION + 1,
                            rollbackFailed: true,
                        },
                    },
                }),
                BACKUP_PASSWORD,
            ),
        };

        await clearTables(true);

        await assert.rejects(
            () => importStorage(forgedDump),
            isRejectedWith(PersistedStorageImportRejection.INVALID_FORMAT),
        );

        assert.equal(await countRecords(SIGNERS_DATA_KEY), 0);
    });

    test("import refuses an unknown envelope type or version", async () => {
        await seedStorage();

        const dump: IPersistedStorageDump = await exportStorage();

        await clearTables(true);

        await assert.rejects(
            () => importStorage({ ...dump, type: "asi-wallet-keyfile" }),
            isRejectedWith(PersistedStorageImportRejection.UNKNOWN_ENVELOPE),
        );

        await assert.rejects(
            () =>
                importStorage({
                    ...dump,
                    version: PERSISTED_STORAGE_DUMP_VERSION + 1,
                }),
            isRejectedWith(PersistedStorageImportRejection.UNKNOWN_ENVELOPE),
        );

        await assert.rejects(
            () => importStorage("{not a json"),
            isRejectedWith(PersistedStorageImportRejection.INVALID_FORMAT),
        );
    });

    test("import rolls back written tables when a write fails", async () => {
        await seedStorage();

        const dump: IPersistedStorageDump = await exportStorage();

        await clearTables(true);

        const insertMany: ITableService<ITableRecord>["insertMany"] =
            storage.insertMany;

        storage.insertMany = async (
            tableName: string,
            records: ITableRecord[],
        ): Promise<void> => {
            if (tableName === ACCOUNTS_DATA_KEY) {
                throw new Error("disk is full");
            }

            await insertMany.call(storage, tableName, records);
        };

        try {
            await assert.rejects(
                () => importStorage(dump),
                (error: unknown) =>
                    error instanceof PersistedStorageImportError &&
                    error.isStorageIntact,
            );
        } finally {
            storage.insertMany = insertMany;
        }

        for (const tableName of [
            SIGNERS_DATA_KEY,
            ACCOUNTS_DATA_KEY,
            CUSTOM_NETWORKS_DATA_KEY,
            INSENSITIVE_CACHE_TABLE_KEY,
        ]) {
            assert.equal(await countRecords(tableName), 0, tableName);
        }

        assert.equal(await metadataRepository.isImportInProgress(), false);
    });

    test("a failed import removes only the records it wrote", async () => {
        await seedStorage();

        const dump: IPersistedStorageDump = await exportStorage();

        await clearTables(true);

        const insertMany: ITableService<ITableRecord>["insertMany"] =
            storage.insertMany;

        storage.insertMany = async (
            tableName: string,
            records: ITableRecord[],
        ): Promise<void> => {
            if (tableName === ACCOUNTS_DATA_KEY) {
                await storage.insert(SIGNERS_DATA_KEY, {
                    id: FOREIGN_SIGNER_ID,
                });
                await storage.insert(ACCOUNTS_DATA_KEY, { id: records[0].id });

                throw new Error("disk is full");
            }

            await insertMany.call(storage, tableName, records);
        };

        try {
            await assert.rejects(
                () => importStorage(dump),
                PersistedStorageImportError,
            );
        } finally {
            storage.insertMany = insertMany;
        }

        assert.deepEqual(
            (await storage.getAll(SIGNERS_DATA_KEY)).map(
                (signer: ITableRecord) => signer.id,
            ),
            [FOREIGN_SIGNER_ID],
        );
        assert.equal(await countRecords(ACCOUNTS_DATA_KEY), 1);
    });

    test("concurrent imports of one dump keep the first import", async () => {
        await seedStorage();

        const dump: IPersistedStorageDump = await exportStorage();

        await clearTables(true);

        const rejections: PromiseRejectedResult[] = selectRejections(
            await Promise.allSettled([importStorage(dump), importStorage(dump)]),
        );

        assert.equal(rejections.length, 1);
        assert.ok(
            isRejectedWith(PersistedStorageImportRejection.STORAGE_NOT_EMPTY)(
                rejections[0].reason,
            ),
        );
        assert.equal(await countRecords(ACCOUNTS_DATA_KEY), ACCOUNT_NAMES.length);
    });

    test("concurrent imports of two dumps never merge them", async () => {
        await seedStorage();

        const firstDump: IPersistedStorageDump = await exportStorage();

        await seedStorage();

        const secondDump: IPersistedStorageDump = await exportStorage();

        await clearTables(true);

        const rejections: PromiseRejectedResult[] = selectRejections(
            await Promise.allSettled([
                importStorage(firstDump),
                importStorage(secondDump),
            ]),
        );

        assert.equal(rejections.length, 1);
        assert.ok(
            isRejectedWith(PersistedStorageImportRejection.STORAGE_NOT_EMPTY)(
                rejections[0].reason,
            ),
        );
        assert.equal(await countRecords(SIGNERS_DATA_KEY), SEEDED_WALLETS_COUNT);
        assert.equal(await countRecords(ACCOUNTS_DATA_KEY), ACCOUNT_NAMES.length);
    });

    test("export, import and clear refuse while a storage write runs", async () => {
        await seedStorage();

        const dump: IPersistedStorageDump = await exportStorage();

        const write: IHeldStorageAccess = holdStorageAccess(
            StorageAccessGuard.runShared,
        );

        try {
            await assert.rejects(() => exportStorage(), StorageBusyError);
            await assert.rejects(() => importStorage(dump), StorageBusyError);
            await assert.rejects(
                () => StorageBootstrap.clear(storageOptions),
                StorageBusyError,
            );
        } finally {
            write.release();
            await write.held;
        }

        assert.equal(await countRecords(SIGNERS_DATA_KEY), SEEDED_WALLETS_COUNT);
    });

    test("export refuses while a wallet cache write is pending", async (t) => {
        await clearTables(false);
        const client: Client = await createClient();
        const repository = InsensitiveCacheStorageRepository.getInstance();
        const save = repository.saveRecord.bind(repository);
        const { promise: started, resolve: signalStarted } = createTestSignal();
        const { promise: gate, resolve: release } = createTestSignal();

        t.mock.method(repository, "saveRecord", async (record) => {
            signalStarted();
            await gate;
            await save(record);
        });

        const create = client.createPrivateKeyWallet(
            { privateKey: client.generatePrivateKey(), accountName: "Cached" },
            WALLET_PASSWORD,
        );

        try {
            await Promise.race([started, create]);
            await setImmediate();
            await assert.rejects(() => exportStorage(), StorageBusyError);
        } finally {
            release();
            try {
                await create;
            } finally {
                await client.close();
            }
        }

        const dump = await exportStorage();
        const tables =
            await ImportPersistedStorageService.decryptPersistedStorageTables(
                dump,
                createPasswordProvider(BACKUP_PASSWORD),
            );
        assert.equal(tables[INSENSITIVE_CACHE_TABLE_KEY].length, 1);
    });

    test("client clear refuses during another client's cache recovery and can retry before import", async (t) => {
        await clearTables(false);

        const reader: Client = await createClient();
        t.after(() => reader.close());

        const clearer: Client = await createClient();
        t.after(() => clearer.close());

        await reader.createPrivateKeyWallet(
            { privateKey: reader.generatePrivateKey(), accountName: "Cached" },
            WALLET_PASSWORD,
        );
        const dump: IPersistedStorageDump = await exportStorage();

        const repository = InsensitiveCacheStorageRepository.getInstance();
        const read = repository.getAllRecords.bind(repository);
        const started = createTestSignal();
        const release = createTestSignal();
        t.mock.method(
            repository,
            "getAllRecords",
            async () => {
                started.resolve();
                await release.promise;

                return read();
            },
            { times: 1 },
        );
        const clear = t.mock.method(StorageManager, "clear", async () => {
            assert.fail("Primary storage clear started during cache recovery");
        });

        const reading = reader.getInsensitiveAccountsData();

        try {
            await Promise.race([
                started.promise,
                reading.then(() =>
                    assert.fail("Cache recovery was not paused"),
                ),
            ]);

            await assert.rejects(
                () => clearer.clearPersistence(),
                StorageBusyError,
            );
            assert.equal(clear.mock.callCount(), 0);
        } finally {
            clear.mock.restore();
            release.resolve();
            await reading;
        }

        await clearer.clearPersistence();

        assert.equal(await countRecords(ACCOUNTS_DATA_KEY), 0);
        assert.equal(await countRecords(INSENSITIVE_CACHE_TABLE_KEY), 0);

        await importStorage(dump);

        assert.equal(await countRecords(ACCOUNTS_DATA_KEY), 1);
        assert.equal(await countRecords(INSENSITIVE_CACHE_TABLE_KEY), 1);
    });

    test("client writes refuse while a storage transfer runs", async () => {
        await seedStorage();

        const client: Client = await createClient();

        const transfer: IHeldStorageAccess = holdStorageAccess(
            StorageAccessGuard.runExclusive,
        );

        try {
            await assert.rejects(
                () =>
                    client.addNetwork("Blocked network", {
                        ...CUSTOM_NETWORK_CONFIG,
                        IndexerURL: "http://blocked-indexer.test",
                    }),
                StorageBusyError,
            );
            await assert.rejects(() => createClient(), StorageBusyError);
            await assert.rejects(
                () => StorageBootstrap.init({ storageOptions }),
                StorageBusyError,
            );
        } finally {
            transfer.release();
            await transfer.held;
            await client.close();
        }

        assert.equal(await countRecords(CUSTOM_NETWORKS_DATA_KEY), 1);
    });

    test("an interrupted import blocks the client and the export until the dump is imported again", async () => {
        await seedStorage();

        const dump: IPersistedStorageDump = await exportStorage();

        const tables: TPersistedStorageTables =
            await ImportPersistedStorageService.decryptPersistedStorageTables(
                dump,
                createPasswordProvider(BACKUP_PASSWORD),
            );

        await clearTables(false);
        await metadataRepository.markImportInProgress();
        await storage.insertMany(SIGNERS_DATA_KEY, tables[SIGNERS_DATA_KEY]);

        await assert.rejects(
            () => createClient(),
            PersistedStorageImportInterruptedError,
        );
        await assert.rejects(() => exportStorage(), PersistedStorageExportError);

        await importStorage(dump);

        assert.equal(await metadataRepository.isImportInProgress(), false);
        assert.equal(await countRecords(SIGNERS_DATA_KEY), SEEDED_WALLETS_COUNT);
        assert.equal(await countRecords(ACCOUNTS_DATA_KEY), ACCOUNT_NAMES.length);

        const client: Client = await createClient();

        await client.close();
    });

    test("clear fails before deleting data in known tables", async () => {
        await seedStorage();

        const tableName: string = "UNKNOWN_TABLE";
        await storage.createTable(tableName, "id");
        await storage.insert(tableName, { id: "unknown-record" });

        try {
            await assert.rejects(
                () => StorageBootstrap.clear(storageOptions),
                (error: unknown) =>
                    error instanceof StorageOperationError &&
                    error.target === tableName,
            );

            assert.equal(await countRecords(tableName), 1);
            assert.equal(
                await countRecords(SIGNERS_DATA_KEY),
                SEEDED_WALLETS_COUNT,
            );
            assert.equal(
                await metadataRepository.getVersion(),
                CURRENT_STORAGE_VERSION,
            );
        } finally {
            await storage.dropTable(tableName);
        }
    });

    test("backup operations without options use the wallet database after close", async (t) => {
        await seedStorage();

        const workingDirectory = process.cwd();
        const temporaryDirectory =
            storageOptions.nodeStorageDir === undefined
                ? undefined
                : await mkdtemp(join(tmpdir(), "asi-sdk-default-storage-"));

        if (temporaryDirectory !== undefined) {
            process.chdir(temporaryDirectory);
        }

        const defaultOptions = {
            nodeStorageDir: DEFAULT_NODE_STORAGE_DIR,
            browserStorageName: DEFAULT_BROWSER_STORAGE_NAME,
        };
        const defaultStorage = storageFabric(defaultOptions);

        t.after(async () => {
            try {
                await StorageBootstrap.clear(defaultOptions);
                await defaultStorage.close();
            } finally {
                if (temporaryDirectory !== undefined) {
                    process.chdir(workingDirectory);
                    await rm(temporaryDirectory, {
                        recursive: true,
                        force: true,
                    });
                }
            }
        });

        const passwordProvider = createPasswordProvider(BACKUP_PASSWORD);
        const dump = await ExportPersistedStorageService.exportPersistedStorage(
            passwordProvider,
        );
        const tables =
            await ImportPersistedStorageService.decryptPersistedStorageTables(
                dump,
                passwordProvider,
            );

        assert.equal(tables[SIGNERS_DATA_KEY].length, SEEDED_WALLETS_COUNT);

        await ImportPersistedStorageService.importPersistedStorage(
            dump,
            passwordProvider,
            defaultOptions,
        );

        const defaultSigners = await defaultStorage.getAll(SIGNERS_DATA_KEY);
        const defaultSchema = await defaultStorage.getById(
            STORAGE_METADATA_DATA_KEY,
            STORAGE_SCHEMA_RECORD_ID,
        );

        assert.equal(defaultSigners.length, SEEDED_WALLETS_COUNT);
        assert.equal(defaultSchema?.version, CURRENT_STORAGE_VERSION);

        await StorageBootstrap.clear();

        assert.equal(await countRecords(SIGNERS_DATA_KEY), 0);
        assert.equal(await metadataRepository.getVersion(), null);
        assert.deepEqual(
            await defaultStorage.getAll(SIGNERS_DATA_KEY),
            defaultSigners,
        );
        assert.deepEqual(
            await defaultStorage.getById(
                STORAGE_METADATA_DATA_KEY,
                STORAGE_SCHEMA_RECORD_ID,
            ),
            defaultSchema,
        );

        await ImportPersistedStorageService.importPersistedStorage(
            dump,
            passwordProvider,
        );

        assert.equal(
            await countRecords(SIGNERS_DATA_KEY),
            SEEDED_WALLETS_COUNT,
        );
        assert.equal(
            await metadataRepository.getVersion(),
            CURRENT_STORAGE_VERSION,
        );
    });

    test("clear empties a storage that a client refuses and lets a client start", async () => {
        await seedStorage();

        await metadataRepository.markPendingMigration(
            CURRENT_STORAGE_VERSION + 1,
        );
        await metadataRepository.markRollbackFailure("restoring SIGNERS");

        await assert.rejects(
            () => createClient(),
            StorageMigrationInterruptedError,
        );

        await StorageBootstrap.clear(storageOptions);

        for (const tableName of [
            SIGNERS_DATA_KEY,
            ACCOUNTS_DATA_KEY,
            CUSTOM_NETWORKS_DATA_KEY,
            INSENSITIVE_CACHE_TABLE_KEY,
        ]) {
            assert.equal(await countRecords(tableName), 0, tableName);
        }

        assert.equal(await metadataRepository.getVersion(), null);

        const client: Client = await createClient();

        await client.close();
    });

    test("export refuses a storage that cannot be imported back", async () => {
        await seedStorage();

        await removeImportedAccount();

        await assert.rejects(() => exportStorage(), PersistedStorageExportError);
    });

    test("export of a newer storage skips the import check", async () => {
        await seedStorage();

        await removeImportedAccount();
        await metadataRepository.saveVersion(CURRENT_STORAGE_VERSION + 10);

        const dump: IPersistedStorageDump = await exportStorage();

        assert.equal(dump.schemaVersion, CURRENT_STORAGE_VERSION + 10);
    });
};
