import test from "node:test";
import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import storage from "node-persist";

import { StorageBusyError } from "@domains/CustomError";
import { CUSTOM_NETWORKS_DATA_KEY } from "@domains/CustomNetworksStorageRepository";
import NodeStorage from "@domains/NodeStorage";
import { SIGNERS_DATA_KEY } from "@domains/SignersStorageRepository";
import {
    STORAGE_METADATA_DATA_KEY,
    STORAGE_SCHEMA_RECORD_ID,
    StorageMetadataStorageRepository,
} from "@domains/StorageMetadataStorageRepository";
import SecretsProvider from "@domains/SecretsProvider";
import { storageFabric } from "@fabrics/storage";
import ExportPersistedStorageService from "@services/ExportPersistedStorageService";
import ImportPersistedStorageService from "@services/ImportPersistedStorageService";
import StorageAccessGuard from "@services/StorageAccessGuard";
import StorageBootstrap from "@services/StorageBootstrap";
import { CUSTOM_NETWORK_CONFIG } from "../network-flow/networks";
import { runPersistedStorageDumpContract } from "./persisted-storage-dump.contract";

const storageOptions = {
    nodeStorageDir: ".tmp/persisted-storage-dump",
};

runPersistedStorageDumpContract(test, storageOptions);

test("import and clear affect only the destination directory", async () => {
    const database = storageFabric(storageOptions);
    const metadata =
        StorageMetadataStorageRepository.getInstance(storageOptions);
    const password = new SecretsProvider(() => ({ password: "backup-password" }));
    const targetOptions = {
        nodeStorageDir: ".tmp/persisted-storage-dump-target",
    };
    const target = NodeStorage.getInstance(targetOptions.nodeStorageDir);
    assert.notEqual(database, target);
    assert.equal(
        NodeStorage.getInstance(resolve(storageOptions.nodeStorageDir)),
        database,
    );

    await StorageBootstrap.clear(storageOptions);
    await StorageBootstrap.clear(targetOptions);

    try {
        const network = {
            id: "backup-network",
            name: "Backup network",
            config: CUSTOM_NETWORK_CONFIG,
        };
        await database.createTable(CUSTOM_NETWORKS_DATA_KEY);
        await database.insert(CUSTOM_NETWORKS_DATA_KEY, network);
        const sourceRecord = await database.getById(
            CUSTOM_NETWORKS_DATA_KEY,
            network.id,
        );
        assert.ok(sourceRecord);

        const dump = await ExportPersistedStorageService.exportPersistedStorage(
            password,
            storageOptions,
        );
        await metadata.markImportInProgress();

        await StorageAccessGuard.runExclusive(async () => {
            await ImportPersistedStorageService.importPersistedStorage(
                dump,
                password,
                targetOptions,
            );
            await assert.rejects(
                () => StorageAccessGuard.runShared(async () => {}),
                StorageBusyError,
            );
        });

        const targetSchema = await target.getById(
            STORAGE_METADATA_DATA_KEY,
            STORAGE_SCHEMA_RECORD_ID,
        );
        assert.equal(targetSchema?.version, dump.schemaVersion);
        assert.equal(targetSchema?.importInProgress, null);
        assert.deepEqual(
            await target.getById(CUSTOM_NETWORKS_DATA_KEY, network.id),
            sourceRecord,
        );

        await StorageBootstrap.clear(targetOptions);

        assert.equal(
            await target.getById(CUSTOM_NETWORKS_DATA_KEY, network.id),
            null,
        );
        assert.equal(
            await target.getById(
                STORAGE_METADATA_DATA_KEY,
                STORAGE_SCHEMA_RECORD_ID,
            ),
            null,
        );
        assert.deepEqual(
            await database.getById(CUSTOM_NETWORKS_DATA_KEY, network.id),
            sourceRecord,
        );
        assert.equal(await metadata.isImportInProgress(), true);
    } finally {
        await StorageBootstrap.clear(targetOptions);
        await StorageBootstrap.clear(storageOptions);
    }
});

test("retry and clear recover when an interrupted import left a truncated table", async () => {
    const database = storageFabric(storageOptions);
    const metadata =
        StorageMetadataStorageRepository.getInstance(storageOptions);
    const password = new SecretsProvider(() => ({ password: "backup-password" }));
    const nodePersist = storage.create({ dir: storageOptions.nodeStorageDir });

    await StorageBootstrap.clear(storageOptions);
    const dump = await ExportPersistedStorageService.exportPersistedStorage(
        password,
        storageOptions,
    );

    for (const recover of [
        () =>
            ImportPersistedStorageService.importPersistedStorage(
                dump,
                password,
                storageOptions,
            ),
        () => StorageBootstrap.clear(storageOptions),
    ]) {
        await metadata.markImportInProgress();
        await writeFile(
            nodePersist.getDatumPath(`table:${SIGNERS_DATA_KEY}`),
            '{"key":',
        );
        await assert.rejects(
            () => database.getAll(SIGNERS_DATA_KEY),
            /does not look like a valid storage file/,
        );

        await recover();

        assert.deepEqual(await database.getAll(SIGNERS_DATA_KEY), []);
        assert.equal(await metadata.isImportInProgress(), false);
    }
});

test("retry registers a table whose file was created before the registry was saved", async () => {
    const database = storageFabric(storageOptions);
    const metadata =
        StorageMetadataStorageRepository.getInstance(storageOptions);
    const password = new SecretsProvider(() => ({ password: "backup-password" }));
    const store = storage.create({ dir: storageOptions.nodeStorageDir });

    await StorageBootstrap.clear(storageOptions);
    const dump = await ExportPersistedStorageService.exportPersistedStorage(
        password,
        storageOptions,
    );
    await metadata.markImportInProgress();
    const file = store.getDatumPath("__tables__");
    const registry = JSON.parse(await readFile(file, "utf8")) as {
        key: string;
        value: string[];
    };
    registry.value = registry.value.filter((name) => name !== SIGNERS_DATA_KEY);
    await writeFile(file, JSON.stringify(registry));

    await ImportPersistedStorageService.importPersistedStorage(
        dump,
        password,
        storageOptions,
    );

    assert.ok((await database.getTableNames()).includes(SIGNERS_DATA_KEY));
});

test("standalone clear preserves wallets when metadata cannot be read", async () => {
    const database = storageFabric(storageOptions);
    const metadata =
        StorageMetadataStorageRepository.getInstance(storageOptions);
    const store = storage.create({ dir: storageOptions.nodeStorageDir });
    const file = store.getDatumPath(`table:${STORAGE_METADATA_DATA_KEY}`);

    await StorageBootstrap.clear(storageOptions);
    await metadata.markImportInProgress();
    await database.insert(SIGNERS_DATA_KEY, { id: "original" });
    const original = await readFile(file);

    try {
        await writeFile(file, '{"key":');
        await assert.rejects(
            () => StorageBootstrap.clear(storageOptions),
            /does not look like a valid storage file/,
        );
        assert.ok(await database.getById(SIGNERS_DATA_KEY, "original"));
    } finally {
        await writeFile(file, original);
        await StorageBootstrap.clear(storageOptions);
    }
});
test("export and clear handle a registered metadata table whose file was never created", async () => {
    const database = storageFabric(storageOptions);
    const store = storage.create({ dir: storageOptions.nodeStorageDir });
    const file = store.getDatumPath(`table:${STORAGE_METADATA_DATA_KEY}`);
    const password = new SecretsProvider(() => ({ password: "backup-password" }));

    await StorageBootstrap.clear(storageOptions);
    const original = await readFile(file);

    try {
        await rm(file);
        assert.ok(
            (await database.getTableNames()).includes(STORAGE_METADATA_DATA_KEY),
        );
        await ExportPersistedStorageService.exportPersistedStorage(
            password,
            storageOptions,
        );
        await StorageBootstrap.clear(storageOptions);
    } finally {
        await writeFile(file, original);
    }
});
