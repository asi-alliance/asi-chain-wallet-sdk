import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import NodeStorage from "@domains/NodeStorage";
import { ITableRecord } from "@domains/TableService";
import StorageAccessGuard from "@services/StorageAccessGuard";
import { storageFabric } from "@fabrics/storage";

import { createTestSignal } from "../utils/test-signal";

export type TStorageWorkerAction =
    | "insert"
    | "hold-insert"
    | "create-table"
    | "hold-create-table"
    | "shared-insert"
    | "hold-exclusive"
    | "nested-exclusive";

interface IStorageReader {
    getTable(tableName: string): Promise<Record<string, ITableRecord>>;
    readTableNames(): Promise<string[]>;
}

const report = async (message: string): Promise<void> => {
    await new Promise<void>((resolve, reject) => {
        process.send!(message, (error: Error | null) => {
            if (error) {
                reject(error);

                return;
            }

            resolve();
        });
    });
};

const hold = async (message: string): Promise<void> => {
    const released = once(process, "message");

    await report(message);
    await released;
};

const holdTableRead = (storage: NodeStorage): void => {
    const reader = storage as unknown as IStorageReader;
    const getTable = reader.getTable.bind(reader);

    reader.getTable = async (tableName: string) => {
        const table = await getTable(tableName);

        await hold("reading");

        return table;
    };
};

const holdRegistryRead = (storage: NodeStorage): void => {
    const reader = storage as unknown as IStorageReader;
    const readTableNames = reader.readTableNames.bind(reader);

    reader.readTableNames = async () => {
        const tableNames = await readTableNames();

        await hold("reading");

        return tableNames;
    };
};

const runNestedExclusive = async (
    storage: NodeStorage,
    tableName: string,
    otherDirectory: string,
): Promise<void> => {
    const other: NodeStorage = new NodeStorage(otherDirectory);
    const { promise: held, resolve: signalHeld } = createTestSignal();
    const { promise: gate, resolve: release } = createTestSignal();
    const failure: Error = new Error("storage operation failed");

    const exclusive = StorageAccessGuard.runExclusive(
        async () => {
            await storage.createTable(tableName, "id");
            await storage.insert(tableName, { id: "first" });
            signalHeld();
            await gate;
            await storage.insert(tableName, { id: "nested" });

            throw failure;
        },
        storage,
    );
    const rejection = assert.rejects(exclusive, failure);
    let waiting: Promise<void> | undefined;

    try {
        await Promise.race([held, exclusive]);
        waiting = storage.insert(tableName, { id: "outside" });
        await delay(200);
        await StorageAccessGuard.runExclusive(
            async () => {
                await other.createTable(tableName, "id");
                await other.insert(tableName, { id: "other" });
            },
            other,
        );
    } finally {
        release();
        await rejection;
        await waiting;
    }

    await storage.insert(tableName, { id: "after-failure" });
    await other.close();
};

const run = async (): Promise<void> => {
    const [directory, action, tableName, id] = process.argv.slice(2);
    const storage =
        action === "shared-insert"
            ? storageFabric({ nodeStorageDir: directory })
            : new NodeStorage(directory);

    assert.ok(storage instanceof NodeStorage);

    await storage.init();
    await hold("ready");
    await report("started");

    switch (action as TStorageWorkerAction) {
        case "hold-insert":
            holdTableRead(storage);
            await storage.insert(tableName, { id, name: id });
            break;
        case "insert":
            await storage.insert(tableName, { id, name: id });
            break;
        case "shared-insert":
            await StorageAccessGuard.runSharedWhenAvailable(
                async () => {
                    await report("acquired");
                    await storage.insert(tableName, { id, name: id });
                },
                storage,
            );
            break;
        case "hold-create-table":
            holdRegistryRead(storage);
            await storage.createTable(tableName, "id");
            break;
        case "create-table":
            await storage.createTable(tableName, "id");
            break;
        case "hold-exclusive":
            await storage.runExclusiveAccess(() => hold("holding"));
            break;
        case "nested-exclusive":
            await runNestedExclusive(storage, tableName, id);
            break;
    }

    await storage.close();
    await report("done");
};

void run().then(
    () => process.disconnect!(),
    (error: unknown) => {
        console.error(error);
        process.exitCode = 1;
        process.disconnect!();
    },
);
