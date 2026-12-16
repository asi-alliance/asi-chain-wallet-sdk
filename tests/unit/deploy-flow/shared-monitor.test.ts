import assert from "node:assert/strict";
import test, { TestContext } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import axios from "axios";
import Client, { ICreateClientOptions } from "@domains/Client";
import ApiClientManager from "@domains/ApiClientManager";
import ApiServiceRegistry from "@domains/ApiServiceRegistry";
import KeysManager from "@services/KeysManager";
import WalletsService from "@services/Wallets";
import { SignedResult } from "@services/Signer";
import { DeployStatus } from "@domains/Deploy";
import { NodeApiProfile } from "@domains/NodeApiProfile";
import { DeploySubmissionUnknownError, DeployTimeoutError, DeployVerdictError } from "@domains/CustomError";
import TransactionReservationsManager from "@services/TransactionReservationsManager";
import { DeployWatchCancelledError, IDeployMonitorSnapshot } from "@services/DeployStatusPoller";
import { flush } from "./pollingNode";

const config = (name: string) => ({
    ValidatorURL: `https://${name}.test/validator`,
    ReadOnlyURL: `https://${name}.test/observer`,
    IndexerURL: `https://${name}.test/graphql`,
    nodeApiProfile: NodeApiProfile.RUST,
    nativeTokenDecimals: 18,
});

interface Reply {
    data: unknown;
    status?: number;
    headers?: Record<string, string>;
}

let nodeStorageDir: string;
test.before(async () => {
    nodeStorageDir = await mkdtemp(join(tmpdir(), "asi-sdk-shared-monitor-"));
});
test.after(() => rm(nodeStorageDir, { recursive: true, force: true }));

const setup = async (
    t: TestContext,
    answer: (url: URL) => Reply | Promise<Reply> = (url) => ({
        data: url.pathname.includes("validator") ? { state: "Pending" } : {},
    }),
    alpha = config("alpha"),
) => {
    const calls: { url: URL; at: number; signal?: AbortSignal }[] = [];
    const original = axios.defaults.adapter;
    axios.defaults.adapter = async (config) => {
        const url = new URL(axios.getUri(config), globalThis.location?.href);
        calls.push({ url, at: Date.now(), signal: config.signal as AbortSignal });
        const { data, status = 200, headers = {} } = await answer(url);
        return { config, data, status, headers, statusText: "" };
    };
    const create = (options?: Partial<ICreateClientOptions>) => Client.create({
        networksConfig: { alpha, beta: config("beta") },
        storageOptions: { nodeStorageDir },
        ...options,
    });
    const clients: Client[] = [];
    const open = async (options?: Partial<ICreateClientOptions>) => {
        const client = await create(options);
        clients.push(client);
        return client;
    };
    t.after(async () => {
        for (const client of clients) await client.close();
        axios.defaults.adapter = original;
    });
    const client = await open();
    const now = Date.UTC(2026, 0, 1);
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
    const advance = async (ms: number) => {
        await flush();
        t.mock.timers.tick(ms);
        await flush();
    };
    return { client, calls, now, advance, create: open };
};

const addReservation = (
    manager: TransactionReservationsManager,
    expirationTime: number,
    { age = 0, defer = false, deployId = "deploy" }: { age?: number; defer?: boolean; deployId?: string } = {},
) => {
    const reservation = {
        id: deployId === "deploy" ? "reservation" : deployId,
        accountId: "account",
        networkId: "alpha",
        pendingAmount: "1000",
        nativeTokenDecimals: 18,
        expirationTime,
        kind: "deploy" as const,
        details: {
            deployId,
            timestamp: new Date(Date.now() - age),
            from: "sender",
        },
    };
    manager.add(reservation.id, reservation, defer);
    return reservation;
};

test("three UI watches and a reservation share the 60 s and 180 s budgets", async (t) => {
    const { client, calls, now, advance } = await setup(t);
    const manager = new TransactionReservationsManager([]);
    t.after(() => manager.close());
    addReservation(manager, now + 2_700_000);
    for (let n = 0; n < 2; n++) client.watchDeploy("deploy");
    ApiServiceRegistry.getInstance().poller.watch("deploy");
    for (let elapsed = 5_000; elapsed < 180_000; elapsed += 5_000) {
        await advance(5_000);
    }
    const budget = (end: number) => {
        const attempts = calls.filter(({ at }) => at < now + end);
        return [
            attempts.filter(({ url }) => url.pathname.includes("validator")).length,
            attempts.filter(({ url }) => url.pathname.includes("observer")).length,
        ];
    };
    assert.deepEqual(budget(60_000), [9, 3]);
    assert.deepEqual(budget(175_000), [17, 7]);
    assert.deepEqual(budget(180_000), [18, 8]);
    assert.equal(calls.filter(({ at }) => at === now + 175_000).length, 2);
    for (let elapsed = 180_000; elapsed <= 2_700_000; elapsed += 5_000) {
        await advance(5_000);
    }
    assert.deepEqual(budget(2_700_000), [103, 51]);
    assert.equal(calls.length, 154);
    assert.equal(manager.has("reservation"), false);
});

test("a reservation survives cancel and timeout, then replays source and block hash", async (t) => {
    let finalizationState = "Pending";
    const { client, calls, now, advance } = await setup(t, (url) => ({
        data: url.pathname.includes("validator")
            ? { state: "Pending" }
            : { blockHash: "block", finalizationState },
    }));
    const events: string[] = [];
    const manager = new TransactionReservationsManager([], {
        onConfirmed: () => events.push("released"),
    });
    t.after(() => manager.close());
    const reservation = addReservation(manager, now + 60_000);
    const first = client.watchDeploy("deploy", { onConfirmed: () => events.push("cancelled UI") });
    const second = client.watchDeploy("deploy", { onConfirmed: () => events.push("timed out UI") }, { timeoutMs: 100 });
    const snapshots: IDeployMonitorSnapshot[] = [];
    const third = client.watchDeploy("deploy", { onSnapshot: (s) => snapshots.push(s) }, { intervalMs: 5 });
    assert.equal(snapshots[0].source, null);
    await advance(0);
    assert.deepEqual(calls.map(({ at }) => at), [now, now]);
    assert.equal(snapshots[1].blockHash, "block");
    assert.equal(snapshots[1].source, "observer");
    first.cancel();
    await advance(100);
    await assert.rejects(first.done, DeployWatchCancelledError);
    await assert.rejects(second.done, DeployTimeoutError);
    assert.ok(manager.has(reservation.id));
    finalizationState = "Finalized";
    await advance(4_900);
    await advance(5_000);
    await advance(5_000);
    assert.deepEqual(await third.done, { deployId: "deploy", blockHash: "block" });
    assert.deepEqual(events, ["released"]);
    assert.deepEqual(snapshots.map(({ result }) => result.status), [
        DeployStatus.DEPLOYING, DeployStatus.INCLUDED_IN_BLOCK, DeployStatus.FINALIZED,
    ]);
    const attempts = calls.length;
    const late: IDeployMonitorSnapshot[] = [];
    const fourth = client.watchDeploy("deploy", { onSnapshot: (s) => late.push(s) });
    assert.deepEqual(late, [snapshots[snapshots.length - 1]]);
    assert.deepEqual(await fourth.done, await third.done);
    const legacy: string[] = [];
    manager.subscribe(reservation.id, {
        onConfirmed: (result) => legacy.push(result.blockHash!),
    }, reservation);
    assert.deepEqual(legacy, ["block"]);
    assert.equal(calls.length, attempts);
});

test("network switches and config edits isolate identical IDs and keep the original endpoint", async (t) => {
    const { client, calls, advance } = await setup(t);
    const oldNetwork = await client.addNetwork("custom", config("old"));
    const old = client.watchDeploy("deploy", {}, { networkId: oldNetwork.id });
    await client.updateNetwork(oldNetwork.id, { name: "renamed", config: { ...oldNetwork.config } });
    const renamed = client.watchDeploy("deploy", {}, { networkId: oldNetwork.id });
    const services = {
        ExplorerURL: "https://explorer.test",
        FaucetURL: "https://faucet.test",
        BridgeBackendURL: "https://bridge.test",
    };
    await client.updateNetwork(oldNetwork.id, { config: services });
    const edited = client.watchDeploy("deploy", {}, { networkId: oldNetwork.id });
    const current = ApiClientManager.getInstance().createNetworkContext(oldNetwork.id);
    assert.equal(current.config.ExplorerURL, services.ExplorerURL);
    const alpha = client.watchDeploy("deploy");
    client.setNetwork("beta");
    const beta = client.watchDeploy("deploy");
    await client.updateNetwork(oldNetwork.id, { config: config("new") });
    const updated = client.watchDeploy("deploy", {}, { networkId: oldNetwork.id });
    await advance(0);
    await advance(5_000);
    await advance(5_000);
    await advance(5_000);
    for (const host of ["old", "new", "alpha", "beta"]) {
        assert.equal(calls.filter(({ url }) => url.hostname === `${host}.test`).length, 8);
    }
    for (const handle of [old, renamed, edited, updated, alpha, beta]) handle.cancel();
});

test("reentrant subscription sees the decided verdict once, with no extra HTTP", async (t) => {
    const { client, calls, advance } = await setup(t, (url) => ({
        data: url.pathname.includes("validator") ? { state: "Rejected" } : {},
    }));
    const order: string[] = [];
    const outer = client.watchDeploy("deploy", {
        onSnapshot: ({ result }) => {
            if (result.status !== DeployStatus.REJECTED) return;
            const inner = client.watchDeploy("deploy", {
                onSnapshot: ({ source }) => order.push(source!),
                onVerdict: () => order.push("inner verdict"),
            });
            void assert.rejects(inner.done, DeployVerdictError);
        },
        onVerdict: () => order.push("outer verdict"),
        onError: () => order.push("outer error"),
    });
    await advance(0);
    await assert.rejects(outer.done, DeployVerdictError);
    assert.deepEqual(order, ["validator", "inner verdict", "outer verdict", "outer error"]);
    assert.equal(calls.length, 2);
});

test("last unsubscribe and close abort reads; reopening ignores old responses", async (t) => {
    const stale: ((value: Reply) => void)[] = [];
    const { client, calls, advance, create } = await setup(t, () => new Promise((resolve) => stale.push(resolve)));
    const first = client.watchDeploy("deploy");
    await advance(0);
    first.cancel();
    assert.ok(calls.slice(0, 2).every(({ signal }) => signal?.aborted));
    const second = client.watchDeploy("deploy");
    await advance(0);
    const closing = client.close();
    const reopening = create();
    await closing;
    await assert.rejects(second.done, DeployWatchCancelledError);
    assert.ok(calls.every(({ signal }) => signal?.aborted));

    const reopened = await reopening;
    let settled = false;
    const current = reopened.watchDeploy("deploy", { onConfirmed: () => { settled = true; } });
    for (const resolve of stale.slice(0, 4)) {
        resolve({ data: { blockHash: "stale", finalizationState: "Finalized" } });
    }
    await advance(0);
    assert.equal(calls.length, 6);
    assert.equal(settled, false);
    stale[5]({ data: { blockHash: "fresh", finalizationState: "Finalized" } });
    assert.deepEqual(await current.done, { deployId: "deploy", blockHash: "fresh" });
});

test("a terminal result during exclusive reservation work is replayed after rearm", async (t) => {
    let state = "Pending";
    const { client, calls, now, advance } = await setup(t, (url) => ({
        data: url.pathname.includes("observer")
            ? { blockHash: "block", finalizationState: state }
            : { state: "Pending" },
    }));
    const released: string[] = [];
    const manager = new TransactionReservationsManager([], {
        onConfirmed: ({ id }) => released.push(id),
    });
    t.after(() => manager.close());
    const reservation = addReservation(manager, now + 60_000);
    const ui = client.watchDeploy("deploy");
    await advance(0);

    let unblock!: () => void;
    const exclusive = manager.runExclusive(reservation.id, () =>
        new Promise<void>((resolve) => { unblock = resolve; }));
    state = "Finalized";
    for (let n = 0; n < 3; n++) await advance(5_000);
    await ui.done;
    assert.deepEqual(released, []);

    const attempts = calls.length;
    unblock();
    await exclusive;
    await advance(0);
    assert.deepEqual(released, [reservation.id]);
    assert.equal(calls.length, attempts);
});

test("malformed execution evidence cannot finalize using the older block hash", async (t) => {
    let blockHash: unknown = "old";
    let finalizationState = "Pending";
    const { client, advance } = await setup(t, (url) => ({
        data: url.pathname.includes("observer")
            ? { blockHash, finalizationState }
            : { state: "Pending" },
    }));
    const finalized: (string | undefined)[] = [];
    const handle = client.watchDeploy("deploy", {
        onConfirmed: (result) => finalized.push(result.blockHash),
    }, { intervalMs: 1_000 });
    await advance(0);
    finalizationState = "Finalized";
    for (const malformed of [123, " ", null, {}]) {
        blockHash = malformed;
        await advance(1_000);
        assert.deepEqual(finalized, []);
    }
    blockHash = "actual";
    await advance(1_000);
    assert.deepEqual(finalized, ["actual"]);
    assert.deepEqual(await handle.done, { deployId: "deploy", blockHash: "actual" });
});

test("a second Client cannot acquire an existing or initializing SDK runtime", async (t) => {
    const { client, create } = await setup(t);
    const watch = client.watchDeploy("deploy");
    await assert.rejects(create({ networksConfig: { other: config("other") } }), /already has an active/);
    assert.equal(client.getCurrentNetworkId(), "alpha");
    const close = client.close();
    const active = create({ networksConfig: { other: config("other") } });
    const competing = create();
    await assert.rejects(competing, /already has an active/);
    await close;
    assert.equal((await active).getCurrentNetworkId(), "other");
    await assert.rejects(watch.done, DeployWatchCancelledError);
});

test("a nested terminal reservation subscriber sees one coherent result", async (t) => {
    let state = "Pending";
    const { advance, now } = await setup(t, (url) => ({
        data: url.pathname.includes("/observer/")
            ? { blockHash: "block", finalizationState: state }
            : { state: "Pending" },
    }));
    const events: string[] = [];
    const manager = new TransactionReservationsManager([], { watchOptions: { intervalMs: 1_000 } });
    t.after(() => manager.close());
    const reservation = addReservation(manager, now + 60_000);
    manager.subscribe(reservation.id, {
        onSnapshot: ({ result }) => {
            if (result.status === DeployStatus.FINALIZED) {
                manager.subscribe(reservation.id, {
                    onSnapshot: ({ result }) => events.push(`snapshot:${result.status}`),
                    onStatus: ({ status }) => events.push(`status:${status}`),
                    onConfirmed: () => events.push("confirmed"),
                });
            }
        },
    });
    await advance(0);
    state = "Finalized";
    await advance(1_000);
    assert.deepEqual(events, ["snapshot:Finalized", "status:Finalized", "confirmed"]);
});

test("exclusive work started by onConfirmed cannot replay the terminal event to the same subscriber", async (t) => {
    const { advance, now } = await setup(t, (url) => ({
        data: url.pathname.includes("/observer/")
            ? { blockHash: "block", finalizationState: "Finalized" }
            : { state: "Pending" },
    }));
    const events: string[] = [];
    const manager = new TransactionReservationsManager([], { onConfirmed: () => events.push("released") });
    t.after(() => manager.close());
    const reservation = addReservation(manager, now + 60_000);
    let exclusive: Promise<void> | undefined;
    manager.subscribe(reservation.id, {
        onConfirmed: () => {
            events.push("confirmed");
            exclusive = manager.runExclusive(reservation.id, async () => {
                throw new Error("replacement failed");
            });
            void exclusive.catch(() => undefined);
        },
    });
    await advance(0);
    await assert.rejects(exclusive!, /replacement failed/);
    await advance(0);
    assert.deepEqual(events, ["confirmed", "released"]);
});

test("a verdict error mutation cannot change a concurrent or late watch", async (t) => {
    const { client, advance } = await setup(t, (url) => ({
        data: url.pathname.includes("/validator/") ? { state: "Rejected", detail: "actual" } : {},
    }));
    const first = client.watchDeploy("deploy", {
        onVerdict: (error) => Object.assign(error, { detail: "mutated", message: "changed" }),
    });
    const second = client.watchDeploy("deploy");
    await advance(0);
    await assert.rejects(first.done, /changed/);
    const originalVerdict = (error: unknown) => error instanceof DeployVerdictError && error.detail === "actual";
    await assert.rejects(second.done, originalVerdict);
    await assert.rejects(client.watchDeploy("deploy").done, originalVerdict);
});

test("a deferred reservation holds funds without reading until explicitly activated", async (t) => {
    const { calls, now, advance } = await setup(t);
    const manager = new TransactionReservationsManager([]);
    t.after(() => manager.close());
    const reservation = addReservation(manager, now + 60_000, { defer: true });
    assert.equal(manager.getKnown(reservation.id).pendingAmount, reservation.pendingAmount);
    await advance(15_000);
    assert.equal(calls.length, 0);
    manager.startMonitoring(reservation.id);
    manager.startMonitoring(reservation.id);
    await advance(0);
    assert.equal(calls.length, 2);
});

test("the terminal cache keeps recent outcomes and does not retain every deploy ID", async (t) => {
    const { client, calls, advance } = await setup(t, (url) => ({
        data: url.pathname.includes("/validator/") ? { state: "Rejected" } : {},
    }));
    const watches = Array.from({ length: 1025 }, (_, n) => client.watchDeploy(`deploy-${n}`));
    await advance(0);
    await Promise.all(watches.map((watch) => assert.rejects(watch.done, DeployVerdictError)));
    const attempts = calls.length;
    await assert.rejects(client.watchDeploy("deploy-1024").done, DeployVerdictError);
    assert.equal(calls.length, attempts);
    await assert.rejects(client.watchDeploy("deploy-0").done, DeployVerdictError);
    assert.equal(calls.length, attempts + 2);
});

test("a watcher joining from the transport cannot start a second poller", async (t) => {
    let attach: (() => void) | undefined;
    const { client, calls, advance } = await setup(t, () => {
        const callback = attach;
        attach = undefined;
        callback?.();
        return { data: {} };
    });
    attach = () => { client.watchDeploy("deploy"); };
    client.watchDeploy("deploy");
    await advance(0);
    assert.equal(calls.length, 2);
});

test("a deferred operation cannot be redirected to a cached confirmation by its caller", async (t) => {
    const { now, client, advance, calls } = await setup(t, (url) => ({
        data: url.pathname.includes("validator") ? { state: "Pending" }
            : url.pathname.endsWith("/other") ? { finalizationState: "Finalized", blockHash: "other" } : {},
    }));
    await client.watchDeploy("other").done;
    const manager = new TransactionReservationsManager([]);
    t.after(() => manager.close());
    const original = addReservation(manager, now + 60_000, { defer: true });
    original.details.deployId = "other";
    original.details.timestamp.setTime(0);
    manager.startMonitoring(original.id);
    await advance(0);
    assert.equal(manager.getKnown(original.id).details.timestamp.getTime(), now);
    assert.equal(calls.length, 4);
    assert.ok(calls.slice(2).every(({ url }) => url.pathname.endsWith("/deploy")));
});

test("reservation subscribers are independent and checked between paired callbacks", async (t) => {
    const { now, advance } = await setup(t);
    const manager = new TransactionReservationsManager([]);
    t.after(() => manager.close());
    const { id } = addReservation(manager, now + 60_000);
    const reported = t.mock.method(console, "error", () => {});
    const events: string[] = [];
    const unsubscribe = manager.subscribe(id, {
        onSnapshot: ({ source }) => { if (source) unsubscribe(); },
        onStatus: () => events.push("after unsubscribe"),
    });
    const callbacks = {
        onStatus: async () => {
            events.push("active");
            throw new Error("subscriber failed");
        },
    };
    const remove = manager.subscribe(id, callbacks);
    manager.subscribe(id, callbacks);
    remove();
    await advance(0);
    assert.deepEqual(events, ["active"]);
    assert.equal(reported.mock.callCount(), 1);
});

test("an async paired onStatus rejection is caught", async (t) => {
    const { now, advance } = await setup(t);
    const reported = t.mock.method(console, "error", () => {});
    const manager = new TransactionReservationsManager([]);
    t.after(() => manager.close());
    const { id } = addReservation(manager, now + 60_000);
    manager.subscribe(id, { onStatus: async () => { throw new Error("subscriber failed"); } });
    await advance(0);
    assert.equal(reported.mock.callCount(), 1);
});

test("cancel during terminal snapshot leaves done settled and suppresses later callbacks", async (t) => {
    const { client } = await setup(t, (url) => ({
        data: url.pathname.includes("validator") ? { state: "Pending" }
            : { finalizationState: "Finalized", blockHash: "final" },
    }));
    const events: string[] = [];
    const watch = client.watchDeploy("deploy", {
        onSnapshot: ({ source }) => { if (source) watch.cancel(); },
        onStatus: () => events.push("status"),
        onConfirmed: () => events.push("confirmed"),
    });
    assert.equal((await watch.done).blockHash, "final");
    assert.deepEqual(events, []);
});

test("same-deploy edits preserve deferred ownership, replacing A → B → A detaches old subscriptions", async (t) => {
    const { now, advance, calls } = await setup(t);
    const manager = new TransactionReservationsManager([]);
    t.after(() => manager.close());
    const original = addReservation(manager, now + 60_000, { defer: true });
    const { id } = original;
    const seen: string[] = [];
    const subscribe = () => manager.subscribe(id, {
        onSnapshot: ({ deployId }) => seen.push(deployId),
    }, original);
    const replace = (deployId: string) => manager.runExclusive(id, async () => {
        manager.replace({ ...original, details: { ...original.details, deployId } });
    });
    subscribe();
    await replace("deploy");
    assert.equal(calls.length, 0);
    await replace("other");
    await advance(0);
    subscribe();
    assert.equal(calls.length, 2);
    await replace("deploy");
    await advance(0);
    subscribe();
    assert.equal(calls.length, 4);
    assert.deepEqual(seen, []);
});

test("reopening with a different explicit storage directory fails before reading the previous one", async (t) => {
    const { client, create } = await setup(t);
    await client.close();
    await assert.rejects(create({ storageOptions: { nodeStorageDir: join(nodeStorageDir, "other") } }),
        /already bound to another directory/);
    assert.equal((await create()).getCurrentNetworkId(), "alpha");
});

for (const exclusive of [false, true]) {
    test(`verdict replay includes onError during reentrant subscription (exclusive: ${exclusive})`, async (t) => {
        const { now, advance } = await setup(t, (url) => ({
            data: url.pathname.includes("validator") ? { state: "Rejected" } : {},
        }));
        const events: string[] = [];
        const manager = new TransactionReservationsManager([], {
            onReleased: () => events.push("released"),
        });
        t.after(() => manager.close());
        const original = addReservation(manager, now + 60_000);
        const subscribe = (label: string) => manager.subscribe(original.id, {
            onVerdict: () => events.push(label + " verdict"),
            onError: () => events.push(label + " error"),
        }, original);
        manager.subscribe(original.id, {
            onVerdict: () => {
                subscribe("nested");
                if (exclusive) void manager.runExclusive(original.id, async () => {});
            },
            onError: () => events.push("original error"),
        }, original);
        await advance(0);
        subscribe("late");
        assert.deepEqual(events.sort(), [
            "late error", "late verdict", "nested error", "nested verdict", "original error", "released",
        ]);
    });
}

test("cached outcomes survive service edits but never cross connection revisions, including A → B → A", async (t) => {
    const { client, calls } = await setup(t, (url) => ({
        data: url.pathname.includes("validator") ? { state: "Pending" }
            : { finalizationState: "Finalized", blockHash: url.hostname },
    }));
    const { id } = await client.addNetwork("cache", config("first"));
    const read = () => client.watchDeploy("deploy", {}, { networkId: id }).done;
    assert.equal((await read()).blockHash, "first.test");
    for (const key of ["ExplorerURL", "FaucetURL", "BridgeBackendURL"]) {
        await client.updateNetwork(id, { config: { [key]: "https://service.test" } });
        assert.equal((await read()).blockHash, "first.test");
        assert.equal(calls.length, 2);
    }
    await client.updateNetwork(id, { config: config("second") });
    assert.equal((await read()).blockHash, "second.test");
    await client.updateNetwork(id, { config: config("first") });
    assert.equal((await read()).blockHash, "first.test");
    assert.equal(calls.length, 6);
});

test("an active reservation edit cannot reroute existing or delayed submit subscribers", async (t) => {
    const { now, advance } = await setup(t, (url) => ({
        data: url.pathname.includes("validator") ? { state: "Pending" }
            : url.pathname.endsWith("/new") ? { finalizationState: "Finalized", blockHash: "new" } : {},
    }));
    const seen: string[] = [];
    const manager = new TransactionReservationsManager([]);
    t.after(() => manager.close());
    const original = addReservation(manager, now + 60_000);
    const subscribe = () => manager.subscribe(original.id, {
        onConfirmed: ({ deployId }) => seen.push(deployId),
    }, original);
    subscribe();
    await advance(0);
    await manager.runExclusive(original.id, async () => {
        manager.replace({ ...original, details: { ...original.details, deployId: "new" } });
        subscribe();
    });
    await advance(0);
    assert.equal(manager.has(original.id), false);
    subscribe();
    assert.deepEqual(seen, []);
});

for (const failEdit of [false, true]) {
    test(`the only owner retains known inclusion across an edit (failed: ${failEdit})`, async (t) => {
        let included = true;
        const { client, now, advance } = await setup(t, (url) => ({
            data: url.pathname.includes("validator") ? { state: "Pending" }
                : included ? { blockHash: "known", finalizationState: "Pending" } : {},
        }));
        const manager = new TransactionReservationsManager([]);
        t.after(() => manager.close());
        const original = addReservation(manager, now + 60_000);
        await advance(0);
        included = false;
        const edit = manager.runExclusive(original.id, async () => {
            if (failEdit) throw new Error("edit failed");
            manager.replace({ ...original, pendingAmount: "2000" });
        });
        if (failEdit) await assert.rejects(edit, /edit failed/);
        else await edit;
        await advance(0);
        const hashes: (string | undefined)[] = [];
        client.watchDeploy("deploy", { onSnapshot: (s) => hashes.push(s.blockHash) });
        await advance(15_000);
        assert.ok(hashes.length > 0);
        assert.ok(hashes.every((hash) => hash === "known"));
    });
}

test("a slow UI watch cannot postpone a default watch's validator verdict", async (t) => {
    const { client, advance, now } = await setup(t, (url) => ({
        data: url.pathname.includes("validator") ? { state: Date.now() === now ? "Pending" : "Rejected" } : {},
    }));
    const first = client.watchDeploy("deploy", {}, { timeoutMs: 30_000 });
    await advance(1_000);
    const second = client.watchDeploy("deploy", {}, { intervalMs: 60_000 });
    await advance(4_000);
    await assert.rejects(first.done, DeployVerdictError);
    await assert.rejects(second.done, DeployVerdictError);
});

test("a UI deadline keeps its final observer check alongside a long reservation", async (t) => {
    const { client, advance, now } = await setup(t, (url) => ({
        data: url.pathname.includes("validator") ? { state: "Pending" }
            : Date.now() === now ? {} : { blockHash: "final", finalizationState: "Finalized" },
    }));
    const manager = new TransactionReservationsManager([]);
    t.after(() => manager.close());
    addReservation(manager, now + 2_700_000);
    const ui = client.watchDeploy("deploy", {}, { timeoutMs: 10_000 });
    await advance(5_000);
    assert.equal((await ui.done).blockHash, "final");
    assert.equal(manager.has("reservation"), false);
});

test("cancelling the faster UI watch cannot remove the other watch's last read", async (t) => {
    const { client, advance, now } = await setup(t, (url) => ({
        data: url.pathname.includes("validator") ? { state: "Pending" }
            : Date.now() < now + 19_000 ? {} : { blockHash: "last", finalizationState: "Finalized" },
    }));
    const slow = client.watchDeploy("deploy", {}, { intervalMs: 60_000, timeoutMs: 24_000 });
    const fast = client.watchDeploy("deploy", {}, { intervalMs: 10_000 });
    await advance(10_000);
    await advance(9_000);
    fast.cancel();
    await advance(1_000);
    await advance(4_000);
    assert.equal((await slow.done).blockHash, "last");
});

test("an explicit UI interval can accelerate an old reservation until cancellation", async (t) => {
    const { client, calls, now, advance } = await setup(t);
    const manager = new TransactionReservationsManager([]);
    t.after(() => manager.close());
    addReservation(manager, now + 2_400_000, { age: 300_000 });
    const ui = client.watchDeploy("deploy", {}, { intervalMs: 2_000, timeoutMs: 20_000 });
    await advance(2_000);
    assert.equal(calls.length, 4);
    ui.cancel();
    await advance(29_999);
    assert.equal(calls.length, 4);
    await advance(1);
    assert.equal(calls.length, 5);
});

test("a new short deadline still gets a read during staggered recovery", async (t) => {
    t.mock.method(Math, "random", () => 0.9);
    const { client, calls, advance, now } = await setup(t, (url) => ({
        data: url.pathname.includes("validator") ? { state: "Pending" }
            : Date.now() === now ? {} : { blockHash: "fresh", finalizationState: "Finalized" },
    }));
    client.watchDeploy("deploy");
    client.watchDeploy("peer");
    await advance(90_000);
    assert.equal(calls.length, 4);
    const ui = client.watchDeploy("deploy", {}, { timeoutMs: 400 });
    await advance(200);
    await advance(200);
    assert.equal((await ui.done).blockHash, "fresh");
});

test("shared watches validate initialIntervalMs and use it only for the first delay", async (t) => {
    const { client, calls, advance } = await setup(t);
    assert.throws(() => client.watchDeploy("deploy", {}, { initialIntervalMs: 0 }), RangeError);
    assert.equal(calls.length, 0);
    client.watchDeploy("deploy", {}, { initialIntervalMs: 2_000, intervalMs: 100 });
    await advance(1_999);
    assert.equal(calls.length, 2);
    await advance(1);
    assert.equal(calls.length, 3);
    await advance(4_999);
    assert.equal(calls.length, 3);
    await advance(1);
    assert.equal(calls.length, 4);
});

test("remounting short UI watches shares the recent reservation reads", async (t) => {
    const { client, calls, now, advance } = await setup(t);
    const manager = new TransactionReservationsManager([]);
    t.after(() => manager.close());
    addReservation(manager, now + 60_000, { age: 300_000 });
    for (let i = 0; i < 5; i++) {
        await advance(10);
        const ui = client.watchDeploy("deploy", {}, { timeoutMs: 4_000 });
        await advance(10);
        ui.cancel();
    }
    assert.equal(calls.length, 2);
});

for (const state of ["Finalized", "Failed", "Rejected", "Expired"]) {
    for (const edit of ["replace", "fail", "redirect"]) {
        test(`${state} during an edit spanning expiry (${edit})`, async (t) => {
            const { now, advance } = await setup(t, (url) => {
                const decided = Date.now() > now;
                if (url.pathname.includes("validator")) {
                    return { data: { state: decided && ["Rejected", "Expired"].includes(state) ? state : "Pending" } };
                }
                return { data: decided ? { blockHash: "ok", finalizationState: state } : {} };
            });
            const events: string[] = [];
            const manager = new TransactionReservationsManager([], {
                onConfirmed: () => events.push("Finalized"),
                onReleased: (_, verdict) => events.push(verdict.state),
                onExpired: () => events.push("timeout"),
            });
            t.after(() => manager.close());
            const original = addReservation(manager, now + 7_000);
            manager.subscribe(original.id, {
                onConfirmed: () => events.push("confirmed"),
                onVerdict: () => events.push("verdict"),
            });
            await advance(1_000);
            const work = manager.runExclusive(original.id, async () => {
                await advance(1_000);
                await advance(6_000);
                assert.deepEqual(events, []);
                if (edit === "fail") throw new Error("edit failed");
                const deployId = edit === "redirect" ? "other" : original.details.deployId;
                manager.replace({ ...original, details: { ...original.details, deployId } });
            });
            if (edit === "fail") await assert.rejects(work, /edit failed/);
            else await work;
            await advance(0);
            assert.deepEqual(events, edit === "redirect" ? ["timeout"]
                : [state === "Finalized" ? "confirmed" : "verdict", state]);
        });
    }
}
