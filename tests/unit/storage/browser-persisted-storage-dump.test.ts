import "fake-indexeddb/auto";

import assert from "node:assert/strict";
import test from "node:test";
import { PERSISTED_STORAGE_LOCK_NAME } from "@config/index";
import BrowserStorage from "@domains/BrowserStorage";
import { StorageBusyError, StorageOperationError } from "@domains/CustomError";
import { CUSTOM_NETWORKS_DATA_KEY } from "@domains/CustomNetworksStorageRepository";
import { InsensitiveCacheStorageRepository } from "@domains/InsensitiveCacheStorageRepository";
import SecretsProvider from "@domains/SecretsProvider";
import { storageAccessFabric } from "@fabrics/storage";
import ExportPersistedStorageService from "@services/ExportPersistedStorageService";
import ImportPersistedStorageService from "@services/ImportPersistedStorageService";
import InsensitiveCacheRepositoryRegistry from "@services/InsensitiveCacheRepositoryRegistry";
import InsensitiveCacheStorageManager from "@services/InsensitiveCacheStorageManager";
import StorageAccessGuard from "@services/StorageAccessGuard";
import StorageBootstrap from "@services/StorageBootstrap";
import StorageManager from "@services/StorageManager";
import StorageMetadataRepositoryRegistry from "@services/StorageMetadataRepositoryRegistry";

import { CUSTOM_NETWORK_CONFIG } from "../network-flow/networks";
import { runPersistedStorageDumpContract } from "./persisted-storage-dump.contract";

Object.defineProperty(globalThis, "window", {
    value: globalThis,
    configurable: true,
});

runPersistedStorageDumpContract(test, {});

test("named IndexedDB databases keep their dumps and locks separate", async () => {
    const sourceOptions = { browserStorageName: "dump-source" };
    const targetOptions = { browserStorageName: "dump-target" };
    const source = BrowserStorage.getInstance(sourceOptions.browserStorageName);
    const target = BrowserStorage.getInstance(targetOptions.browserStorageName);
    const sourceMetadata = StorageMetadataRepositoryRegistry.forStorage(source);
    const targetMetadata = StorageMetadataRepositoryRegistry.forStorage(target);
    const password = new SecretsProvider(() => ({ password: "backup-password" }));
    const exportSource = () =>
        ExportPersistedStorageService.exportPersistedStorage(
            password,
            sourceOptions,
        );

    assert.equal(
        BrowserStorage.getInstance().getStorageLockName(),
        PERSISTED_STORAGE_LOCK_NAME,
    );
    await assert.rejects(
        () => StorageBootstrap.init({ storageOptions: sourceOptions }),
        StorageOperationError,
    );
    await assert.rejects(
        () => StorageManager.init(sourceOptions),
        StorageOperationError,
    );

    try {
        const network = {
            id: "backup-network",
            name: "Backup network",
            config: CUSTOM_NETWORK_CONFIG,
        };
        await source.createTable(CUSTOM_NETWORKS_DATA_KEY);
        await source.insert(CUSTOM_NETWORKS_DATA_KEY, network);
        const sourceRecord = await source.getById(
            CUSTOM_NETWORKS_DATA_KEY,
            network.id,
        );
        assert.ok(sourceRecord);

        const dump = await exportSource();
        await sourceMetadata.markImportInProgress();

        await StorageAccessGuard.runExclusive(
            async () => {
                await assert.rejects(exportSource, StorageBusyError);
                await ImportPersistedStorageService.importPersistedStorage(
                    dump,
                    password,
                    targetOptions,
                );
            },
            storageAccessFabric(source),
        );

        assert.deepEqual(
            await target.getById(CUSTOM_NETWORKS_DATA_KEY, network.id),
            sourceRecord,
        );
        assert.equal(await targetMetadata.getVersion(), dump.schemaVersion);

        await StorageBootstrap.clear(targetOptions);
        assert.equal(await target.getById(CUSTOM_NETWORKS_DATA_KEY, network.id), null);
        assert.equal(await targetMetadata.getVersion(), null);
        assert.deepEqual(
            await source.getById(CUSTOM_NETWORKS_DATA_KEY, network.id),
            sourceRecord,
        );
        assert.equal(await sourceMetadata.isImportInProgress(), true);
    } finally {
        await StorageBootstrap.clear(targetOptions);
        await StorageBootstrap.clear(sourceOptions);
        await target.close();
        await source.close();
    }
});

test("cache records stay in their selected IndexedDB database", async (t) => {
    const defaultOptions = { storage: BrowserStorage.getInstance() };
    const namedStorage = BrowserStorage.getInstance("cache-isolation");
    const namedOptions = { storage: namedStorage };
    const record = {
        id: "shared-cache-id",
        address: "default-address",
        publicKey: "default-public-key",
        createdAt: 1,
        updatedAt: 1,
    };
    const namedRecord = {
        ...record,
        address: "named-address",
        publicKey: "named-public-key",
    };

    t.after(async () => {
        await InsensitiveCacheStorageManager.delete(record.id);
        await namedStorage.close();
    });

    await Promise.all([
        InsensitiveCacheStorageManager.save(record),
        InsensitiveCacheStorageManager.save(namedRecord, namedOptions),
    ]);

    assert.strictEqual(
        InsensitiveCacheStorageRepository.getInstance(),
        InsensitiveCacheRepositoryRegistry.forStorage(defaultOptions.storage),
    );
    assert.deepEqual(
        await InsensitiveCacheStorageManager.get(record.id, defaultOptions),
        record,
    );
    assert.deepEqual(
        await InsensitiveCacheStorageManager.get(record.id, namedOptions),
        namedRecord,
    );

    await InsensitiveCacheStorageManager.clear(namedOptions);

    assert.equal(
        await InsensitiveCacheStorageManager.get(record.id, namedOptions),
        null,
    );
    assert.deepEqual(await InsensitiveCacheStorageManager.get(record.id), record);
});

test("StorageManager isolates writes and clears by database", async (t) => {
    const source = { storage: BrowserStorage.getInstance("manager-source") };
    const target = { storage: BrowserStorage.getInstance("manager-target") };
    const sourceNetwork = {
        id: "shared-network-id",
        name: "Source network",
        config: CUSTOM_NETWORK_CONFIG,
        isDefault: false,
    };
    const targetNetwork = { ...sourceNetwork, name: "Target network" };
    const defaultNetworks = await StorageManager.getCustomNetworks();

    t.after(() => {
        StorageManager.close(target);
        StorageManager.close(source);
    });

    await StorageManager.init(source);
    await StorageManager.init(target);
    await StorageManager.saveCustomNetwork(sourceNetwork, source);
    await StorageManager.saveCustomNetwork(targetNetwork, target);

    assert.deepEqual(
        (await StorageManager.getCustomNetworks(source)).map(({ name }) => name),
        [sourceNetwork.name],
    );
    assert.deepEqual(
        (await StorageManager.getCustomNetworks(target)).map(({ name }) => name),
        [targetNetwork.name],
    );
    assert.deepEqual(
        await StorageManager.getCustomNetworks(),
        defaultNetworks,
    );

    StorageManager.close(target);

    assert.equal(source.storage.isInitialized(), true);
    assert.equal(target.storage.isInitialized(), false);

    await StorageManager.clear(target);

    assert.deepEqual(await StorageManager.getCustomNetworks(target), []);
    assert.deepEqual(
        (await StorageManager.getCustomNetworks(source)).map(({ name }) => name),
        [sourceNetwork.name],
    );
});
