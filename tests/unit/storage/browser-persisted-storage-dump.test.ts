import "fake-indexeddb/auto";

import assert from "node:assert/strict";
import test from "node:test";
import { PERSISTED_STORAGE_LOCK_NAME } from "@config/index";
import { AccountsStorageRepository } from "@domains/AccountsStorageRepository";
import BrowserStorage from "@domains/BrowserStorage";
import Client from "@domains/Client";
import { StorageBusyError, StorageOperationError } from "@domains/CustomError";
import { CUSTOM_NETWORKS_DATA_KEY } from "@domains/CustomNetworksStorageRepository";
import SecretsProvider from "@domains/SecretsProvider";
import { storageAccessFabric } from "@fabrics/storage";
import ExportPersistedStorageService from "@services/ExportPersistedStorageService";
import ImportPersistedStorageService from "@services/ImportPersistedStorageService";
import StorageAccessGuard from "@services/StorageAccessGuard";
import StorageBootstrap from "@services/StorageBootstrap";
import StorageManager from "@services/StorageManager";
import StorageMetadataRepositoryRegistry from "@services/StorageMetadataRepositoryRegistry";

import { CUSTOM_NETWORK_CONFIG, NETWORKS_CONFIG } from "../network-flow/networks";
import { runPersistedStorageDumpContract } from "./persisted-storage-dump.contract";

Object.defineProperty(globalThis, "window", {
    value: globalThis,
    configurable: true,
});

const walletStorageOptions = { browserStorageName: "wallet-runtime" };

runPersistedStorageDumpContract(test, walletStorageOptions);

test("named IndexedDB databases keep their dumps and locks separate", async () => {
    const sourceOptions = { browserStorageName: "dump-source" };
    const targetOptions = { browserStorageName: "dump-target" };
    const source = BrowserStorage.getInstance(sourceOptions.browserStorageName);
    const target = BrowserStorage.getInstance(targetOptions.browserStorageName);
    const sourceAccounts = new AccountsStorageRepository(sourceOptions);
    const targetAccounts = new AccountsStorageRepository(undefined, target);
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
    assert.notEqual(source, target);
    assert.equal(sourceAccounts.getRawDB(), source);
    assert.equal(targetAccounts.getRawDB(), target);
    await assert.rejects(
        () =>
            Client.create({
                networksConfig: NETWORKS_CONFIG,
                storageOptions: sourceOptions,
            }),
        (error: unknown) =>
            error instanceof StorageOperationError &&
            error.target === sourceOptions.browserStorageName,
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
