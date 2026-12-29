import test, { TestContext } from "node:test";
import assert from "node:assert/strict";
import { ChildProcess, fork } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import NodeStorage from "@domains/NodeStorage";
import SecretsProvider from "@domains/SecretsProvider";
import {
    PersistedStorageImportError,
    StorageBusyError,
} from "@domains/CustomError";
import { CUSTOM_NETWORKS_DATA_KEY } from "@domains/CustomNetworksStorageRepository";
import { StorageMetadataStorageRepository } from "@domains/StorageMetadataStorageRepository";
import StorageAccessGuard from "@services/StorageAccessGuard";
import ImportPersistedStorageService from "@services/ImportPersistedStorageService";
import { storageFabric } from "@fabrics/storage";
import { createPersistedStorageDump } from "@fabrics/storageDump";

import { runStorageContract } from "./storage.contract";
import type { TStorageWorkerAction } from "./node-storage-worker";
import { CUSTOM_NETWORK_CONFIG } from "../network-flow/networks";
import { createTestSignal } from "../utils/test-signal";

runStorageContract(
    test,
    () =>
        new NodeStorage(path.join(process.cwd(), ".tmp", crypto.randomUUID())),
);

const PROCESS_TIMEOUT_MS: number = 20_000;
const CONTENTION_WAIT_MS: number = 200;

class StorageProcess {
    private readonly child: ChildProcess;
    private readonly completion: Promise<number | null>;
    private readonly events: EventEmitter = new EventEmitter();
    private readonly messages: Set<string> = new Set();
    private error: Error | null = null;

    constructor(
        directory: string,
        action: TStorageWorkerAction,
        tableName: string,
        id: string = "",
    ) {
        this.child = fork(
            new URL("./node-storage-worker.ts", import.meta.url),
            [directory, action, tableName, id],
            {
                execArgv: ["--import", "tsx"],
                stdio: ["ignore", "ignore", "inherit", "ipc"],
            },
        );
        this.completion = new Promise((resolve) =>
            this.child.once("close", resolve),
        );

        this.child.on("error", (error: Error) => {
            this.error = error;
        });
        this.child.on("message", (message: unknown) => {
            if (typeof message === "string") {
                this.messages.add(message);
                this.events.emit(message);
            }
        });
    }

    public hasMessage(message: string): boolean {
        return this.messages.has(message);
    }

    public async waitForMessage(message: string): Promise<void> {
        if (this.hasMessage(message)) {
            return;
        }

        await Promise.race([
            once(this.events, message),
            this.completion.then((code) => {
                throw (
                    this.error ??
                    new Error(
                        `Storage process exited with code ${code} before '${message}'`,
                    )
                );
            }),
        ]);
    }

    public release(): void {
        this.child.send("continue");
    }

    public async start(): Promise<void> {
        await this.waitForMessage("ready");
        this.release();
        await this.waitForMessage("started");
    }

    public async finish(): Promise<void> {
        await this.waitForMessage("done");

        assert.equal(await this.completion, 0);
    }

    public async terminate(): Promise<void> {
        if (this.child.exitCode === null && this.child.signalCode === null) {
            this.child.kill("SIGKILL");
        }

        await this.completion;
    }
}

const createProcessStorage = async (t: TestContext) => {
    const directory: string = await mkdtemp(
        path.join(os.tmpdir(), "node-storage-processes-"),
    );
    const processes: StorageProcess[] = [];

    t.after(async () => {
        await Promise.all(processes.map((worker) => worker.terminate()));
        await rm(directory, { recursive: true, force: true });
    });

    return {
        directory,
        createProcess: (
            action: TStorageWorkerAction,
            tableName: string,
            id: string = "",
            storageDir: string = directory,
        ): StorageProcess => {
            const worker: StorageProcess = new StorageProcess(
                storageDir,
                action,
                tableName,
                id,
            );

            processes.push(worker);

            return worker;
        },
    };
};

test(
    "overlapping inserts from separate processes keep both records",
    { timeout: PROCESS_TIMEOUT_MS },
    async (t) => {
        const { directory, createProcess } = await createProcessStorage(t);
        const storage: NodeStorage = new NodeStorage(directory);

        await storage.createTable("users", "id");
        await storage.createTable("accounts", "id");

        const first = createProcess("hold-insert", "users", "first");
        const second = createProcess("insert", "users", "second");
        const independent = createProcess("insert", "accounts", "independent");

        await Promise.all([
            first.waitForMessage("ready"),
            second.waitForMessage("ready"),
            independent.waitForMessage("ready"),
        ]);
        await first.start();
        await first.waitForMessage("reading");
        await second.start();
        await independent.start();
        await independent.finish();
        await delay(CONTENTION_WAIT_MS);

        assert.equal(second.hasMessage("done"), false);

        first.release();
        await Promise.all([first.finish(), second.finish()]);

        assert.deepEqual(
            (await storage.getAll("users")).map(({ id }) => id).sort(),
            ["first", "second"],
        );
        assert.ok(await storage.getById("accounts", "independent"));
    },
);

test(
    "overlapping table creation from separate processes preserves the registry",
    { timeout: PROCESS_TIMEOUT_MS },
    async (t) => {
        const { directory, createProcess } = await createProcessStorage(t);
        const storage: NodeStorage = new NodeStorage(directory);
        const first = createProcess("hold-create-table", "users");
        const second = createProcess("create-table", "accounts");

        await Promise.all([
            first.waitForMessage("ready"),
            second.waitForMessage("ready"),
        ]);
        await first.start();
        await first.waitForMessage("reading");
        await second.start();
        await delay(CONTENTION_WAIT_MS);

        assert.equal(second.hasMessage("done"), false);

        first.release();
        await Promise.all([first.finish(), second.finish()]);

        assert.deepEqual(
            (await storage.getTableNames()).sort(),
            ["accounts", "users"],
        );
    },
);

test(
    "exclusive directory access is independent of other directories",
    { timeout: PROCESS_TIMEOUT_MS },
    async (t) => {
        const { directory, createProcess } = await createProcessStorage(t);
        const firstDirectory: string = path.join(directory, "first");
        const secondDirectory: string = path.join(directory, "second");
        const firstStorage: NodeStorage = new NodeStorage(firstDirectory);
        const secondStorage: NodeStorage = new NodeStorage(secondDirectory);

        await firstStorage.createTable("users", "id");
        await secondStorage.createTable("users", "id");

        const holder = createProcess("hold-exclusive", "", "", firstDirectory);
        const writer = createProcess("insert", "users", "other", secondDirectory);

        await holder.start();
        await holder.waitForMessage("holding");

        await assert.rejects(
            () => StorageAccessGuard.runShared(async () => {}, firstStorage),
            StorageBusyError,
        );
        await writer.start();
        await writer.finish();

        assert.ok(await secondStorage.getById("users", "other"));

        holder.release();
        await holder.finish();
    },
);

test(
    "a waiting process can write after the exclusive holder is killed",
    { timeout: PROCESS_TIMEOUT_MS },
    async (t) => {
        const { directory, createProcess } = await createProcessStorage(t);
        const storage: NodeStorage = new NodeStorage(directory);

        await storage.createTable("users", "id");

        const holder = createProcess("hold-exclusive", "");
        const writer = createProcess("shared-insert", "users", "after-exit");

        await Promise.all([
            holder.waitForMessage("ready"),
            writer.waitForMessage("ready"),
        ]);
        await holder.start();
        await holder.waitForMessage("holding");

        await writer.start();
        await delay(CONTENTION_WAIT_MS);

        assert.equal(writer.hasMessage("acquired"), false);

        await holder.terminate();
        await writer.finish();

        assert.ok(await storage.getById("users", "after-exit"));
    },
);

test(
    "a waiting table write can continue when the previous writer is killed",
    { timeout: PROCESS_TIMEOUT_MS },
    async (t) => {
        const { directory, createProcess } = await createProcessStorage(t);
        const storage: NodeStorage = new NodeStorage(directory);

        await storage.createTable("users", "id");
        await storage.insert("users", { id: "committed" });

        const holder = createProcess("hold-insert", "users", "interrupted");
        const writer = createProcess("insert", "users", "after-exit");

        await Promise.all([
            holder.waitForMessage("ready"),
            writer.waitForMessage("ready"),
        ]);
        await holder.start();
        await holder.waitForMessage("reading");
        await writer.start();
        await delay(CONTENTION_WAIT_MS);

        assert.equal(writer.hasMessage("done"), false);

        await holder.terminate();
        await writer.finish();

        assert.deepEqual(
            (await storage.getAll("users")).map(({ id }) => id).sort(),
            ["after-exit", "committed"],
        );
    },
);

test(
    "exclusive access allows nested storage operations and releases on failure",
    { timeout: PROCESS_TIMEOUT_MS },
    async (t) => {
        const { directory, createProcess } = await createProcessStorage(t);
        const firstDirectory: string = path.join(directory, "first");
        const secondDirectory: string = path.join(directory, "second");
        const first = new NodeStorage(firstDirectory);
        const second = new NodeStorage(secondDirectory);
        const worker = createProcess(
            "nested-exclusive",
            "users",
            secondDirectory,
            firstDirectory,
        );

        await worker.start();
        await worker.finish();

        assert.ok(await second.getById("users", "other"));
        assert.deepEqual(
            (await first.getAll("users")).map(({ id }) => id).sort(),
            ["after-failure", "first", "nested", "outside"],
        );
    },
);

test(
    "a failed import holds exclusive access through rollback",
    { timeout: PROCESS_TIMEOUT_MS },
    async (t) => {
        const { directory, createProcess } = await createProcessStorage(t);
        const storageOptions = { nodeStorageDir: directory };
        const storage = storageFabric(storageOptions);
        const metadata =
            StorageMetadataStorageRepository.getInstance(storageOptions);
        const password = new SecretsProvider(() => ({ password: "backup-password" }));
        const recordId: string = "foreign-record";
        const { promise: marked, resolve: signalMarked } = createTestSignal();
        const { promise: gate, resolve: release } = createTestSignal();

        await storage.createTable(CUSTOM_NETWORKS_DATA_KEY, "id");

        const dump = await createPersistedStorageDump({
            schemaRecord: null,
            tables: {
                [CUSTOM_NETWORKS_DATA_KEY]: [
                    {
                        id: recordId,
                        name: "Imported network",
                        config: CUSTOM_NETWORK_CONFIG,
                        createdAt: Date.now(),
                    },
                ],
            },
            passwordProvider: password,
        });
        const markImportInProgress = metadata.markImportInProgress.bind(metadata);

        t.mock.method(metadata, "markImportInProgress", async () => {
            await markImportInProgress();
            signalMarked();
            await gate;
        });
        t.mock.method(metadata, "restoreVersion", async () => {
            throw new Error("schema update failed");
        });

        const writer = createProcess("insert", CUSTOM_NETWORKS_DATA_KEY, recordId);

        await writer.waitForMessage("ready");

        const importing = ImportPersistedStorageService.importPersistedStorage(
            dump,
            password,
            storageOptions,
        );
        const rejection = assert.rejects(importing, PersistedStorageImportError);

        try {
            await Promise.race([marked, importing]);
            await writer.start();
            await delay(CONTENTION_WAIT_MS);

            assert.equal(writer.hasMessage("done"), false);
        } finally {
            release();
            await rejection;
        }

        await writer.finish();

        assert.equal(
            (await storage.getById(CUSTOM_NETWORKS_DATA_KEY, recordId))?.name,
            recordId,
        );
        assert.equal(await metadata.isImportInProgress(), false);
    },
);
