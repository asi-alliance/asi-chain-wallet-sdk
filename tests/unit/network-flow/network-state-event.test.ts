import test from "node:test";
import assert from "node:assert/strict";

import Client, { ISignDeployRequest } from "@domains/Client";
import ApiClientManager from "@domains/ApiClientManager";
import { NATIVE_TOKEN_DECIMALS_AMOUNT } from "@config/index";
import { CustomNetworksStorageRepository } from "@domains/CustomNetworksStorageRepository";
import StorageManager from "@services/StorageManager";
import {
    NetworkBusyError,
    ReservationAction,
    ReservationActionInProgressError,
} from "@domains/CustomError";
import {
    INetworkConfig,
    INetworkRecord,
    INetworkRecordInput,
    INetworksState,
    IPersistedNetworkRecord,
    NetworkId,
} from "@domains/Network";
import {
    CUSTOM_NETWORK_CONFIG,
    NETWORKS_CONFIG,
    RUST_NETWORK,
    SCALA_NETWORK,
} from "./networks";
import { createTestSignal } from "../utils/test-signal";

const CUSTOM_NETWORK: string = "Custom network";
const SHARED_NETWORK: string = "Shared network";

const OTHER_NETWORK_CONFIG: INetworkConfig = {
    ...CUSTOM_NETWORK_CONFIG,
    IndexerURL: "http://other-indexer.test:8080/v1/graphql",
};

const STORAGE_OPTIONS = { nodeStorageDir: ".tmp/network-state-event" };

const STORAGE_FAILURE: RegExp = /storage is unavailable/;
const SAME_NAME_FAILURE: RegExp = /Network with the same name already exists/;

const SIGN_DEPLOY_REQUEST: ISignDeployRequest = {
    walletId: "wallet-1",
    accountId: "account-1",
    term: "Nil",
};

interface INetworkStateContext {
    client: Client;
    events: INetworksState[];
}

const createContext = async (): Promise<INetworkStateContext> => {
    const events: INetworksState[] = [];

    const client: Client = await Client.create({
        networksConfig: NETWORKS_CONFIG,
        defaultNetwork: SCALA_NETWORK,
        storageOptions: STORAGE_OPTIONS,
        eventDispatcher: {
            onNetworksChanged: (networksState: INetworksState) => {
                events.push(networksState);
            },
        },
    });

    return { client, events };
};

const failingWrite = async (): Promise<never> => {
    throw new Error("storage is unavailable");
};

const originalWrites = {
    save: StorageManager.saveCustomNetwork,
    update: StorageManager.updateCustomNetwork,
    remove: StorageManager.deleteCustomNetwork,
};

const whileWriteFails = async (
    breakWrite: () => void,
    action: () => Promise<unknown>,
): Promise<void> => {
    breakWrite();

    try {
        await assert.rejects(action, STORAGE_FAILURE);
    } finally {
        StorageManager.saveCustomNetwork = originalWrites.save;
        StorageManager.updateCustomNetwork = originalWrites.update;
        StorageManager.deleteCustomNetwork = originalWrites.remove;
    }
};

const names = (networksState: INetworksState): string[] =>
    networksState.networks.map((record: INetworkRecord) => record.name);

const countStoredByName = async (name: string): Promise<number> =>
    (await StorageManager.getCustomNetworks()).filter(
        (record: IPersistedNetworkRecord) => record.name === name,
    ).length;

const removeNetworksAndClose = async (
    client: Client,
    networks: INetworkRecord[],
): Promise<void> => {
    try {
        for (const { id } of networks) {
            await client.removeNetwork(id);
        }
    } finally {
        await client.close();
    }
};

interface IHeldWrite<TArgs extends unknown[]> {
    write: (...args: TArgs) => Promise<void>;
    reached: Promise<void>;
    release: () => void;
}

const holdWrite = <TArgs extends unknown[]>(
    write: (...args: TArgs) => Promise<void>,
): IHeldWrite<TArgs> => {
    const { promise: reached, resolve: markReached } = createTestSignal();
    const { promise: gate, resolve: release } = createTestSignal();

    return {
        write: async (...args: TArgs): Promise<void> => {
            markReached();
            await gate;
            await write(...args);
        },
        reached,
        release,
    };
};

const isNetworkCleanupError = (error: unknown, networkId: NetworkId): boolean =>
    error instanceof ReservationActionInProgressError &&
    error.action === ReservationAction.NETWORK_CLEANUP &&
    error.networkId === networkId;

const isNetworkBusyError = (error: unknown, networkId: NetworkId): boolean =>
    error instanceof NetworkBusyError && error.networkId === networkId;

interface IBusyNetwork {
    done: Promise<void>;
    release: () => void;
}

const keepNetworkBusy = (networkId: NetworkId): IBusyNetwork => {
    let release!: () => void;

    const gate: Promise<void> = new Promise<void>((resolve) => {
        release = resolve;
    });

    const done: Promise<void> =
        ApiClientManager.getInstance().runNetworkOperation(() => gate, {
            networkId,
        });

    return { done, release };
};

console.log("\n[TEST NETWORKS]");
console.log("    Default networks:", SCALA_NETWORK, RUST_NETWORK);

test("service URLs follow the selected network and survive storage restoration", async () => {
    const { client }: INetworkStateContext = await createContext();
    const urls = {
        BridgeBackendURL: "https://bridge.example",
        ExplorerURL: "https://explorer.example",
        FaucetURL: "https://faucet.example",
    };

    const custom: INetworkRecord = await client.addNetwork(CUSTOM_NETWORK, {
        ...CUSTOM_NETWORK_CONFIG,
        ...urls,
    });

    client.setNetwork(custom.id);

    assert.equal(
        client.getCurrentNetwork().config.BridgeBackendURL,
        urls.BridgeBackendURL,
    );
    assert.equal(client.getCurrentNetwork().config.ExplorerURL, urls.ExplorerURL);
    assert.equal(client.getCurrentNetwork().config.FaucetURL, urls.FaucetURL);

    await client.updateNetwork(custom.id, {
        config: { ExplorerURL: "https://new-explorer.example" },
    });

    assert.equal(
        client.getCurrentNetwork().config.ExplorerURL,
        "https://new-explorer.example",
    );
    assert.equal(client.getCurrentNetwork().config.FaucetURL, urls.FaucetURL);

    await client.close();

    const { client: restored }: INetworkStateContext = await createContext();
    const restoredConfig: INetworkConfig = restored.getNetwork(custom.id).config;

    assert.equal(restoredConfig.BridgeBackendURL, urls.BridgeBackendURL);
    assert.equal(restoredConfig.ExplorerURL, "https://new-explorer.example");
    assert.equal(restoredConfig.FaucetURL, urls.FaucetURL);
    assert.equal(restored.getCurrentNetwork().config.BridgeBackendURL, undefined);

    await restored.updateNetwork(custom.id, {
        config: {
            BridgeBackendURL: undefined,
            ExplorerURL: undefined,
            FaucetURL: undefined,
        },
    });

    const clearedConfig: INetworkConfig = restored.getNetwork(custom.id).config;

    assert.equal(clearedConfig.BridgeBackendURL, undefined);
    assert.equal(clearedConfig.ExplorerURL, undefined);
    assert.equal(clearedConfig.FaucetURL, undefined);

    await restored.close();

    const { client: reopened }: INetworkStateContext = await createContext();
    const reopenedConfig: INetworkConfig = reopened.getNetwork(custom.id).config;

    assert.equal(reopenedConfig.BridgeBackendURL, undefined);
    assert.equal(reopenedConfig.ExplorerURL, undefined);
    assert.equal(reopenedConfig.FaucetURL, undefined);

    await reopened.removeNetwork(custom.id);
    await reopened.close();
});

test("startup skips malformed stored networks and restores valid legacy records", async (t) => {
    const legacy: IPersistedNetworkRecord = {
        id: "legacy-custom-network",
        name: CUSTOM_NETWORK,
        config: CUSTOM_NETWORK_CONFIG,
    };
    const legacyWithBlankName: IPersistedNetworkRecord = {
        id: "legacy-blank-network-name",
        name: " ",
        config: OTHER_NETWORK_CONFIG,
    };
    const malformedValue = { toString: null };
    const invalidRecords: unknown[] = [
        null,
        { ...legacy, id: 12 },
        { ...legacy, id: "invalid-name", name: malformedValue },
        { ...legacy, id: "missing-config", config: null },
        {
            ...legacy,
            id: "invalid-profile",
            config: { ...legacy.config, nodeApiProfile: malformedValue },
        },
        {
            ...legacy,
            id: "missing-endpoint",
            config: { ...legacy.config, ReadOnlyURL: undefined },
        },
        {
            ...legacy,
            id: "invalid-endpoint",
            config: { ...legacy.config, ValidatorURL: "/validator" },
        },
        {
            ...legacy,
            id: "invalid-service-url",
            config: { ...legacy.config, ExplorerURL: "/explorer" },
        },
    ];
    t.mock.method(
        CustomNetworksStorageRepository.prototype,
        "getAllCustomNetworks",
        async () => [...invalidRecords, legacy, legacyWithBlankName],
    );
    const warn = t.mock.method(console, "warn", () => {});

    const { client }: INetworkStateContext = await createContext();
    t.after(() => client.close());

    assert.deepEqual(client.getNetworks().map(({ id }) => id), [
        SCALA_NETWORK,
        RUST_NETWORK,
        legacy.id,
        legacyWithBlankName.id,
    ]);
    assert.deepEqual(client.getNetwork(legacy.id), {
        ...legacy,
        config: {
            ...legacy.config,
            nativeTokenDecimals: NATIVE_TOKEN_DECIMALS_AMOUNT,
        },
        isDefault: false,
    });
    assert.equal(
        client.getNetwork(legacyWithBlankName.id).name,
        legacyWithBlankName.name,
    );
    assert.equal(warn.mock.callCount(), invalidRecords.length);

    warn.mock.resetCalls();
    assert.deepEqual(await StorageManager.getCustomNetworks(), [
        legacy,
        legacyWithBlankName,
    ]);
    assert.equal(warn.mock.callCount(), invalidRecords.length);
});

test("invalid service URLs are rejected without saving the network", async () => {
    const { client }: INetworkStateContext = await createContext();

    for (const config of [
        { BridgeBackendURL: "//other.example" },
        { BridgeBackendURL: "/bridge-api" },
        { ExplorerURL: "/explorer" },
        { FaucetURL: "javascript:alert(1)" },
    ]) {
        await assert.rejects(
            () =>
                client.addNetwork(CUSTOM_NETWORK, {
                    ...CUSTOM_NETWORK_CONFIG,
                    ...config,
                }),
            /Invalid (BridgeBackendURL|ExplorerURL|FaucetURL)/,
        );
    }

    assert.equal(client.getNetworks().length, 2);

    await client.close();
});

test("partial network updates reject undefined required endpoints", async (t) => {
    const { client, events }: INetworkStateContext = await createContext();
    const custom: INetworkRecord = await client.addNetwork(
        CUSTOM_NETWORK,
        CUSTOM_NETWORK_CONFIG,
    );
    t.after(async () => {
        await client.removeNetwork(custom.id);
        await client.close();
    });

    const manager: ApiClientManager = ApiClientManager.getInstance();
    const storedNetworks: IPersistedNetworkRecord[] =
        await StorageManager.getCustomNetworks();
    events.length = 0;

    for (const config of [
        { ValidatorURL: undefined },
        { ReadOnlyURL: undefined },
        { IndexerURL: undefined },
    ]) {
        const [field] = Object.keys(config);
        const error: RegExp = new RegExp(`Invalid ${field}: URL is required`);

        await assert.rejects(
            () => client.updateNetwork(custom.id, { config }),
            error,
        );
        assert.throws(() => manager.updateNetwork(custom.id, { config }), error);
    }

    assert.deepEqual(client.getNetwork(custom.id), custom);
    assert.deepEqual(await StorageManager.getCustomNetworks(), storedNetworks);
    assert.equal(events.length, 0);

    const updatedIndexerUrl: string = "https://updated-indexer.example/graphql";
    await client.updateNetwork(custom.id, {
        config: { IndexerURL: updatedIndexerUrl },
    });

    assert.deepEqual(client.getNetwork(custom.id).config, {
        ...custom.config,
        IndexerURL: updatedIndexerUrl,
    });
});

test("a failed storage write changes neither the state nor the listeners", async () => {
    console.log("\n=== FAILED STORAGE WRITE ===");

    const { client, events }: INetworkStateContext = await createContext();

    const custom: INetworkRecord = await client.addNetwork(
        CUSTOM_NETWORK,
        CUSTOM_NETWORK_CONFIG,
    );

    assert.equal(events.length, 1);

    await whileWriteFails(
        () => {
            StorageManager.saveCustomNetwork = failingWrite;
        },
        () =>
            client.addNetwork("Unsaved network", {
                ...CUSTOM_NETWORK_CONFIG,
                IndexerURL: "http://unsaved-indexer.test:8080/v1/graphql",
            }),
    );

    console.log("    Networks after the failed add:", names(events[0]));

    assert.equal(client.getNetworks().length, 3);

    await whileWriteFails(
        () => {
            StorageManager.updateCustomNetwork = failingWrite;
        },
        () => client.updateNetwork(custom.id, { name: "Unsaved name" }),
    );

    console.log(
        "    Name after the failed update:",
        client.getNetwork(custom.id).name,
    );

    assert.equal(client.getNetwork(custom.id).name, CUSTOM_NETWORK);

    await whileWriteFails(
        () => {
            StorageManager.deleteCustomNetwork = failingWrite;
        },
        () => client.removeNetwork(custom.id),
    );

    console.log("    Network survived the failed remove:", custom.id);

    assert.equal(client.getNetwork(custom.id).id, custom.id);
    assert.equal(events.length, 1);

    assert.equal(await client.removeNetwork(custom.id), undefined);
    await client.close();
});

test("removing the selected network returns its record and reports the new selection", async () => {
    console.log("\n=== REMOVE OF THE SELECTED NETWORK ===");

    const { client, events }: INetworkStateContext = await createContext();

    const custom: INetworkRecord = await client.addNetwork(
        CUSTOM_NETWORK,
        CUSTOM_NETWORK_CONFIG,
    );

    client.setNetwork(custom.id);

    assert.equal(client.getCurrentNetworkId(), custom.id);

    events.length = 0;

    const removed: INetworkRecord =
        await client.removeNetworkWithResult(custom.id);

    assert.deepEqual(removed, custom);
    assert.equal(await countStoredByName(custom.name), 0);

    const [networksState]: INetworksState[] = events;

    console.log("    Networks in the event:", names(networksState));
    console.log(
        "    Selected in the event:",
        networksState.selectedNetwork.name,
    );

    assert.equal(events.length, 1);
    assert.equal(networksState.networks.length, 2);
    assert.equal(
        networksState.networks.some(
            (record: INetworkRecord) => record.id === custom.id,
        ),
        false,
    );

    const selectedId: NetworkId = networksState.selectedNetwork.id;

    assert.notEqual(selectedId, custom.id);
    assert.equal(client.getCurrentNetworkId(), selectedId);

    await assert.rejects(
        () => client.removeNetworkWithResult(custom.id),
        /Network config is not found/,
    );
    assert.equal(events.length, 1);
    assert.equal(client.getCurrentNetworkId(), selectedId);

    await client.close();
});

test("adding, renaming and selecting a network each report the full networks state", async () => {
    console.log("\n=== NETWORKS STATE EVENTS ===");

    const { client, events }: INetworkStateContext = await createContext();

    const initialState: INetworksState = client.getNetworksState();

    console.log("    Initial networks:", names(initialState));

    assert.deepEqual(names(initialState).sort(), [RUST_NETWORK, SCALA_NETWORK].sort());
    assert.equal(initialState.selectedNetwork.name, SCALA_NETWORK);
    assert.equal(events.length, 0);

    const custom: INetworkRecord = await client.addNetwork(
        CUSTOM_NETWORK,
        CUSTOM_NETWORK_CONFIG,
    );

    await client.updateNetwork(custom.id, { name: "Renamed network" });

    client.setNetwork(custom.id);

    const [added, renamed, selected]: INetworksState[] = events;

    console.log("    Networks after add:", names(added));
    console.log("    Networks after rename:", names(renamed));
    console.log("    Selected after switch:", selected.selectedNetwork.name);

    assert.equal(events.length, 3);

    assert.ok(names(added).includes(CUSTOM_NETWORK));
    assert.equal(added.selectedNetwork.name, SCALA_NETWORK);

    assert.ok(names(renamed).includes("Renamed network"));
    assert.equal(names(renamed).includes(CUSTOM_NETWORK), false);
    assert.equal(renamed.selectedNetwork.name, SCALA_NETWORK);

    assert.equal(selected.selectedNetwork.id, custom.id);
    assert.deepEqual(client.getNetworksState(), selected);

    client.setNetwork(initialState.selectedNetwork.id);

    await client.removeNetwork(custom.id);
    await client.close();
});

test("a busy network is refused at once without waiting for the queued network writes", async () => {
    console.log("\n=== BUSY NETWORK UPDATE AND REMOVAL ===");

    const { client, events }: INetworkStateContext = await createContext();

    const custom: INetworkRecord = await client.addNetwork(
        CUSTOM_NETWORK,
        CUSTOM_NETWORK_CONFIG,
    );

    const busyNetwork: IBusyNetwork = keepNetworkBusy(custom.id);

    const { write, release }: IHeldWrite<[INetworkRecordInput]> = holdWrite(
        originalWrites.save,
    );

    StorageManager.saveCustomNetwork = write;

    let isQueuedWriteSettled: boolean = false;

    const queuedAdd: Promise<INetworkRecord> = client
        .addNetwork("Queued network", OTHER_NETWORK_CONFIG)
        .finally(() => {
            isQueuedWriteSettled = true;
        });

    events.length = 0;

    let updateError: unknown = null;
    let removeError: unknown = null;
    let isQueuedWriteSettledOnRefusal: boolean = true;

    try {
        updateError = await client
            .updateNetwork(custom.id, { name: "Busy rename" })
            .catch((error: unknown) => error);
        removeError = await client
            .removeNetwork(custom.id)
            .catch((error: unknown) => error);

        isQueuedWriteSettledOnRefusal = isQueuedWriteSettled;
    } finally {
        release();
        StorageManager.saveCustomNetwork = originalWrites.save;
    }

    const queued: INetworkRecord = await queuedAdd;

    busyNetwork.release();
    await busyNetwork.done;

    const storedCustom: IPersistedNetworkRecord | undefined = (
        await StorageManager.getCustomNetworks()
    ).find((record: IPersistedNetworkRecord) => record.id === custom.id);

    console.log("    Update refused:", (updateError as Error).constructor.name);
    console.log("    Remove refused:", (removeError as Error).constructor.name);
    console.log(
        "    Queued write settled at the refusal:",
        isQueuedWriteSettledOnRefusal,
    );

    assert.ok(isNetworkBusyError(updateError, custom.id));
    assert.ok(isNetworkBusyError(removeError, custom.id));
    assert.equal(isQueuedWriteSettledOnRefusal, false);
    assert.equal(client.getNetwork(custom.id).name, CUSTOM_NETWORK);
    assert.equal(storedCustom?.name, CUSTOM_NETWORK);
    assert.deepEqual(
        events.map((networksState: INetworksState) => names(networksState).length),
        [4],
    );

    await client.removeNetwork(queued.id);
    await client.removeNetwork(custom.id);
    await client.close();
});

test("concurrent adds of the same network name store a single record", async (t) => {
    console.log("\n=== CONCURRENT ADD OF THE SAME NAME ===");

    const { client }: INetworkStateContext = await createContext();

    const results: PromiseSettledResult<INetworkRecord>[] =
        await Promise.allSettled([
            client.addNetwork(SHARED_NETWORK, CUSTOM_NETWORK_CONFIG),
            client.addNetwork(SHARED_NETWORK, OTHER_NETWORK_CONFIG),
        ]);
    const added: INetworkRecord[] = results
        .filter((result) => result.status === "fulfilled")
        .map((result) => result.value);
    const duplicate = results.find((result) => result.status === "rejected");

    t.after(() => removeNetworksAndClose(client, added));

    console.log("    Settled statuses:", results.map((result) => result.status));

    assert.equal(added.length, 1);
    assert.ok(duplicate);
    assert.match(String(duplicate.reason), SAME_NAME_FAILURE);

    const storedCount: number = await countStoredByName(SHARED_NETWORK);

    console.log("    Stored records with the shared name:", storedCount);

    assert.equal(storedCount, 1);
    assert.equal(client.getNetworks().length, 3);
});

test("concurrent renames of different networks to one name store a single record", async (t) => {
    console.log("\n=== CONCURRENT RENAME TO THE SAME NAME ===");

    const { client }: INetworkStateContext = await createContext();
    const networks: INetworkRecord[] = [];

    t.after(() => removeNetworksAndClose(client, networks));

    const first: INetworkRecord = await client.addNetwork(
        CUSTOM_NETWORK,
        CUSTOM_NETWORK_CONFIG,
    );
    networks.push(first);

    const second: INetworkRecord = await client.addNetwork(
        "Second network",
        OTHER_NETWORK_CONFIG,
    );
    networks.push(second);

    const results: PromiseSettledResult<INetworkRecord>[] =
        await Promise.allSettled(
            networks.map(async (network: INetworkRecord) => {
                await client.updateNetwork(network.id, { name: SHARED_NETWORK });

                return network;
            }),
        );
    const renamed = results.find((result) => result.status === "fulfilled");
    const duplicate = results.find((result) => result.status === "rejected");

    console.log("    Settled statuses:", results.map((result) => result.status));

    assert.ok(renamed);
    assert.ok(duplicate);
    assert.match(String(duplicate.reason), SAME_NAME_FAILURE);

    const storedCount: number = await countStoredByName(SHARED_NETWORK);

    console.log("    Stored records with the shared name:", storedCount);

    assert.equal(storedCount, 1);

    for (const { id, name } of networks) {
        const expectedName: string =
            id === renamed.value.id ? SHARED_NETWORK : name;

        assert.equal(client.getNetwork(id).name, expectedName);
    }
});

test("signDeploy is rejected while the selected network is being updated", async (t) => {
    console.log("\n=== SIGN DEPLOY DURING NETWORK UPDATE ===");

    const { client }: INetworkStateContext = await createContext();

    const custom: INetworkRecord = await client.addNetwork(
        CUSTOM_NETWORK,
        CUSTOM_NETWORK_CONFIG,
    );

    t.after(async () => {
        try {
            await client.removeNetwork(custom.id);
        } finally {
            await client.close();
        }
    });

    client.setNetwork(custom.id);

    const { write, reached, release }: IHeldWrite<[INetworkRecordInput]> =
        holdWrite(originalWrites.update);

    StorageManager.updateCustomNetwork = write;

    const updating: Promise<void> = client.updateNetwork(custom.id, {
        name: "Renamed network",
    });

    try {
        await Promise.race([reached, updating]);

        await assert.rejects(client.signDeploy(SIGN_DEPLOY_REQUEST), (error) =>
            isNetworkCleanupError(error, custom.id),
        );
    } finally {
        release();
        StorageManager.updateCustomNetwork = originalWrites.update;
        await updating;
    }

    console.log("    signDeploy rejected with NETWORK_CLEANUP during update");

    assert.equal(client.getNetwork(custom.id).name, "Renamed network");
});

test("signDeploy is rejected while the selected network is being removed", async (t) => {
    console.log("\n=== SIGN DEPLOY DURING NETWORK REMOVAL ===");

    const { client }: INetworkStateContext = await createContext();

    t.after(() => client.close());

    const custom: INetworkRecord = await client.addNetwork(
        CUSTOM_NETWORK,
        CUSTOM_NETWORK_CONFIG,
    );

    client.setNetwork(custom.id);

    const { write, reached, release }: IHeldWrite<[NetworkId]> = holdWrite(
        originalWrites.remove,
    );

    StorageManager.deleteCustomNetwork = write;

    const removing: Promise<void> = client.removeNetwork(custom.id);

    try {
        await Promise.race([reached, removing]);

        await assert.rejects(client.signDeploy(SIGN_DEPLOY_REQUEST), (error) =>
            isNetworkCleanupError(error, custom.id),
        );
    } finally {
        release();
        StorageManager.deleteCustomNetwork = originalWrites.remove;
        await removing;
    }

    console.log("    signDeploy rejected with NETWORK_CLEANUP during removal");

    assert.equal(
        client
            .getNetworks()
            .some((record: INetworkRecord) => record.id === custom.id),
        false,
    );
});
