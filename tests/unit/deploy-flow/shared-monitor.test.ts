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
import { ApiRequestError, BalanceUnavailableError, DeploySubmissionUnknownError, DeployTimeoutError, DeployVerdictError } from "@domains/CustomError";
import TransactionReservationsManager from "@services/TransactionReservationsManager";
import { DeployWatchCancelledError, IDeployMonitorSnapshot } from "@services/DeployStatusPoller";
import { ReadRateLimitError } from "@services/ReadRateLimiter";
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
    const readRateLimitKey = (url: URL) => url.origin;
    const create = (options?: Partial<ICreateClientOptions>) => Client.create({
        networksConfig: { alpha, beta: config("beta") },
        readRateLimitKey,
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

test("three adaptive UI watches and a reservation share the 60 s and 180 s budgets", async (t) => {
    const { client, calls, now, advance } = await setup(t);
    const manager = new TransactionReservationsManager([]);
    t.after(() => manager.close());
    addReservation(manager, now + 2_700_000);
    const adaptive = { initialIntervalMs: 5_000 };
    for (let n = 0; n < 2; n++) {
        client.watchDeploy("deploy", {}, adaptive);
    }
    ApiServiceRegistry.getInstance().poller.watch("deploy", {}, adaptive);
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

test("long gateway 429 blocks SDK and direct reads while deadlines and other origins keep running", async (t) => {
    let throttle = true;
    t.mock.method(Math, "random", () => 0.5);
    const { client, calls, now, advance } = await setup(t, (url) => {
        if (url.hostname === "alpha.test" && throttle) {
            throttle = false;
            return { status: 429, headers: { "Retry-After": "90" }, data: {} };
        }
        return { data: url.pathname.includes("validator") ? { state: "Pending" } : {} };
    });
    const events: string[] = [];
    const manager = new TransactionReservationsManager([], {
        onExpired: () => events.push("expired"),
        onReleased: () => events.push("released"),
    });
    t.after(() => manager.close());
    addReservation(manager, now + 120_000);
    const ui = client.watchDeploy("deploy", {}, { timeoutMs: 20_000 });
    client.watchDeploy("deploy", {}, { networkId: "beta" });
    await advance(0);
    const alphaCalls = () => calls.filter(({ url }) => url.hostname === "alpha.test").length;
    assert.equal(alphaCalls(), 2);
    await assert.rejects(client.exploreDeploy("Nil"), (error: unknown) =>
        error instanceof ApiRequestError && error.retryAtMs === now + 90_000 &&
        error.resumeAtMs === error.retryAtMs);
    await assert.rejects(
        ApiClientManager.getInstance().getObserverClient().getDataAtNameByBlockHash({}),
        ReadRateLimitError,
    );
    let fetches = 0;
    await assert.rejects(client.getReadRateLimiter().runRead("https://alpha.test/api/data-at-name-by-block-hash", async () => {
        fetches++;
        return new Response(null, { status: 200 });
    }), ReadRateLimitError);
    await advance(20_000);
    await assert.rejects(ui.done, DeployTimeoutError);
    assert.deepEqual(events, []);
    assert.ok(manager.has("reservation"));
    await advance(70_000);
    assert.equal(alphaCalls(), 2);
    assert.equal(fetches, 0);
    assert.ok(calls.some(({ url, at }) => url.hostname === "beta.test" && at > now));
    await advance(500);
    assert.equal(alphaCalls(), 2);
    await advance(1);
    assert.ok(alphaCalls() > 2);
    await advance(29_499);
    assert.deepEqual(events, ["expired"]);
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

for (const mode of ["local pause", "HTTP 429"]) {
    test(`reservation can confirm after a ${mode} in its final window`, async (t) => {
        t.mock.method(Math, "random", () => 0.5);
        let elapsed = 0;
        const { client, calls, now, advance } = await setup(t, (url) => {
            if (url.pathname.includes("validator")) return { data: { state: "Pending" } };
            if (mode === "HTTP 429" && elapsed === 55_000) {
                return { data: {}, status: 429, headers: { "Retry-After": "2" } };
            }
            return { data: elapsed >= 54_000 ? { blockHash: "fresh", finalizationState: "Finalized" } : {} };
        });
        const results: string[] = [];
        const manager = new TransactionReservationsManager([], {
            onConfirmed: () => results.push("confirmed"),
            onExpired: () => results.push("expired"),
        });
        t.after(() => manager.close());
        addReservation(manager, now + 60_000, { age: 2_640_000 });
        const ui = mode === "HTTP 429"
            ? client.watchDeploy("deploy", {}, { timeoutMs: 180_000, initialIntervalMs: 30_000 })
            : undefined;
        const tick = async (ms: number) => {
            elapsed += ms;
            await advance(ms);
        };
        await tick(0);
        await tick(30_000);
        await tick(23_000);
        if (mode === "local pause") {
            await assert.rejects(client.getReadRateLimiter().runRead("https://alpha.test/status",
                async () => new Response(null, { status: 429, headers: { "Retry-After": "4" } })),
                ReadRateLimitError);
        }
        await tick(2_000);
        await tick(2_500);
        assert.deepEqual(results, []);
        await tick(1);
        await tick(2_499);
        assert.deepEqual(results, ["confirmed"]);
        assert.deepEqual(
            calls.filter(({ url }) => url.pathname.includes("/observer/")).map(({ at }) => at - now),
            mode === "local pause" ? [0, 57_501] : [0, 55_000, 57_501],
        );
        if (ui) assert.deepEqual(await ui.done, { deployId: "deploy", blockHash: "fresh" });
    });
}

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

for (const stalled of [false, true]) {
    test(`known inclusion survives a ${stalled ? "stalled" : "throttled"} observer refresh after a validator hint`, async (t) => {
        let releaseValidator!: (reply: Reply) => void;
        let reads = 0;
        const { client, advance } = await setup(t, (url) => {
            if (url.pathname.includes("validator")) {
                return new Promise<Reply>((resolve) => { releaseValidator = resolve; });
            }
            if (++reads === 1) return { data: { blockHash: "included", finalizationState: "Pending" } };
            if (stalled) return new Promise<Reply>(() => {});
            return { data: {}, status: 429, headers: { "Retry-After": "60" } };
        });
        const handle = client.watchDeploy("deploy");
        await advance(0);
        releaseValidator({ data: { state: "Finalized" } });
        await advance(0);
        const snapshots: IDeployMonitorSnapshot[] = [];
        const late = client.watchDeploy("deploy", { onSnapshot: (snapshot) => snapshots.push(snapshot) });
        assert.equal(snapshots[0].result.status, DeployStatus.INCLUDED_IN_BLOCK);
        assert.equal(snapshots[0].blockHash, "included");
        handle.cancel();
        late.cancel();
    });
}

test("SDK resumes distinct monitors at different transport times after a short pause", async (t) => {
    let random = 0;
    t.mock.method(Math, "random", () => (random = (random + 53) % 997) / 997);
    const { client, calls, advance, now } = await setup(t, (url) => Date.now() === now
        ? { data: {}, status: 429, headers: { "Retry-After": "3" } }
        : { data: url.pathname.includes("/validator/") ? { state: "Pending" } : {} });
    for (let n = 0; n < 10; n++) client.watchDeploy(`deploy-${n}`, {}, { initialIntervalMs: 5_000 });
    await advance(0);
    await advance(5_000);
    assert.equal(calls.length, 20);
    for (let n = 0; n < 100; n++) await advance(10);
    await advance(9_000);
    for (let n = 0; n < 100; n++) await advance(10);
    for (const [source, due] of [["validator", 5_000], ["observer", 15_000]] as const) {
        const resumed = calls.slice(20).filter(({ url }) => url.pathname.includes(source)).slice(0, 10);
        assert.equal(resumed.length, 10);
        assert.ok(new Set(resumed.map(({ at }) => at)).size > 5);
        assert.ok(resumed.every(({ at }) => at > now + due && at <= now + due + 1_000));
    }
});

test("closing a client releases only its own deploy subscriptions", async (t) => {
    const { client, create, calls, advance } = await setup(t);
    const [second, third] = await Promise.all([create(), create()]);
    const firstWatch = client.watchDeploy("deploy");
    const secondWatch = second.watchDeploy("deploy");
    await advance(0);
    assert.equal(calls.length, 2);

    await Promise.all([client.close(), third.close()]);
    await assert.rejects(firstWatch.done, DeployWatchCancelledError);
    assert.equal(second.getCurrentNetworkId(), "alpha");
    await advance(5_000);
    assert.equal(calls.length, 4);
    await second.close();
    await assert.rejects(secondWatch.done, DeployWatchCancelledError);
    await advance(5_000);
    assert.equal(calls.length, 4);

    const reopened = await create({ networksConfig: { other: config("other") } });
    assert.equal(reopened.getCurrentNetworkId(), "other");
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

test("a short pause initiated by a direct read still staggers the next SDK ticks", async (t) => {
    let random = 0;
    t.mock.method(Math, "random", () => (random = (random + 101) % 997) / 997);
    const { client, calls, advance, now } = await setup(t);
    for (let n = 0; n < 5; n++) client.watchDeploy(`deploy-${n}`, {}, { initialIntervalMs: 5_000 });
    await advance(0);
    await assert.rejects(client.getReadRateLimiter().runRead("https://alpha.test/status",
        async () => new Response(null, { status: 429, headers: { "Retry-After": "1" } })),
        ReadRateLimitError);
    await advance(5_000);
    assert.equal(calls.length, 10);
    for (let n = 0; n < 100; n++) await advance(10);
    const resumed = calls.slice(10);
    assert.equal(resumed.length, 5);
    assert.equal(new Set(resumed.map(({ at }) => at)).size, 5);
    assert.ok(resumed.every(({ at }) => at > now + 5_000 && at <= now + 6_000));
});

test("browser-relative submit 429 joins the right pause and stays an unknown outcome", async (t) => {
    const { client, create, calls } = await setup(t, () => ({
        status: 429, data: {}, headers: { "Retry-After": "30" },
    }));
    await client.close();
    const location = Object.getOwnPropertyDescriptor(globalThis, "location");
    Object.defineProperty(globalThis, "location", {
        configurable: true, value: { href: "https://alpha.test/app/index.html" },
    });
    t.after(() => {
        if (location) Object.defineProperty(globalThis, "location", location);
        else Reflect.deleteProperty(globalThis, "location");
    });
    const opened = await create({
        networksConfig: { alpha: { ...config("alpha"), ValidatorURL: "" } },
    });
    const deploy = ApiServiceRegistry.getInstance().deploy;
    await assert.rejects(deploy.submitSignedDeploy({ signature: "deploy" } as SignedResult), DeploySubmissionUnknownError);
    await assert.rejects(opened.exploreDeploy("Nil"), ApiRequestError);
    assert.deepEqual(calls.map(({ url }) => url.href), ["https://alpha.test/api/deploy"]);
});

test("a Rust submit rejected with raw Axios 429 is still an unknown outcome", async (t) => {
    const { client, create } = await setup(t);
    await client.close();
    axios.defaults.adapter = async (config) => {
        throw new axios.AxiosError("Limited", "ERR_BAD_REQUEST", config, undefined, {
            config, status: 429, data: {}, headers: {}, statusText: "",
        });
    };
    await create({ networksConfig: { alpha: { ...config("alpha"), ValidatorURL: "" } } });
    const deploy = ApiServiceRegistry.getInstance().deploy;
    await assert.rejects(deploy.submitSignedDeploy({ signature: "deploy" } as SignedResult), DeploySubmissionUnknownError);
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

for (const retry of ["0", "1", "Wed, 21 Oct 2015 07:28:00 GMT"]) {
    test(`persistent 429 (${retry}) never speeds up an old reservation`, async (t) => {
        t.mock.method(Math, "random", () => 0);
        const { now, advance, calls } = await setup(t, () => ({
            data: {}, status: 429, headers: { "Retry-After": retry },
        }));
        const manager = new TransactionReservationsManager([]);
        t.after(() => manager.close());
        addReservation(manager, now + 65_000, { age: 2_635_000 });
        for (let elapsed = 0; elapsed < 65_000; elapsed += 100) await advance(100);
        for (const [source, max] of [["validator", 3], ["observer", 3]] as const) {
            const reads = calls.filter(({ url }) => url.pathname.includes(source));
            assert.ok(reads.length <= max, `${source} attempted ${reads.length} reads`);
            assert.equal(reads[0].at, now);
            assert.ok(reads[1].at >= now + (source === "validator" ? 30_000 : 60_000));
        }
    });
}

test("a pause spanning the last check still allows one read before expiry", async (t) => {
    t.mock.method(Math, "random", () => 0.5);
    const { now, advance, calls } = await setup(t, (url) => {
        if (url.pathname.includes("validator")) return { data: { state: "Pending" } };
        return Date.now() === now
            ? { data: {}, status: 429, headers: { "Retry-After": "8" } }
            : { data: { finalizationState: "Finalized", blockHash: "late" } };
    });
    const manager = new TransactionReservationsManager([]);
    t.after(() => manager.close());
    addReservation(manager, now + 12_000, { age: 2_688_000 });
    await advance(7_000);
    await advance(1_501);
    assert.equal(calls.length, 4);
    assert.equal(calls.filter(({ url }) => url.pathname.includes("observer")).length, 2);
    assert.equal(manager.has("reservation"), false);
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

test("public balance reads distinguish manual and scheduled recovery", async (t) => {
    const address = WalletsService.deriveAddressFromPublicKey(KeysManager.generateKeyPair().publicKey);
    const { client, calls, advance, now } = await setup(t, () => ({
        data: { expr: [{ ExprInt: { data: "42" } }] },
    }));
    t.mock.method(Math, "random", () => 0.5);
    const options = { background: true, schedule: {} };
    await assert.rejects(client.getReadRateLimiter().runRead("https://alpha.test/status",
        async () => new Response(null, { status: 429, headers: { "Retry-After": "1" } })),
        ReadRateLimitError);
    await assert.rejects(client.getBalance(address, options), (error: unknown) =>
        error instanceof BalanceUnavailableError && error.retryAtMs === now + 1_000 &&
        error.resumeAtMs === now + 1_501);
    await advance(1_000);
    assert.equal(await client.getBalance(address), 42n);
    await assert.rejects(client.getBalance(address, options), (error: unknown) =>
        error instanceof BalanceUnavailableError && error.retryAtMs === now + 1_000 &&
        error.resumeAtMs === now + 1_501);
    assert.equal(calls.length, 1);
    await advance(501);
    assert.equal(await client.getBalance(address, options), 42n);
    assert.equal(calls.length, 2);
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

const splitOrigins = { ...config("alpha"), ValidatorURL: "https://queue.test/validator" };

test("a validator pause cannot substitute defaults for signing parameters", async (t) => {
    const { client, now, advance, calls } = await setup(t, (url) => ({
        data: url.hostname === "queue.test"
            ? { shardId: "actual", minPhloPrice: 9, maxPhloLimit: 500 }
            : [{ blockInfo: { blockNumber: 42 } }],
    }), splitOrigins);
    const session = ApiClientManager.getInstance().getNetworkSession();
    const { blocks } = ApiServiceRegistry.getInstance();
    const blocked = (error: unknown) => error instanceof ReadRateLimitError &&
        error.retryAtMs === now + 10_000;
    await assert.rejects(client.getReadRateLimiter().runRead(splitOrigins.ValidatorURL,
        async () => new Response(null, { status: 429, headers: { "Retry-After": "10" } })), blocked);
    await assert.rejects(session.getSigningParameters("requested"), blocked);
    await assert.rejects(client.getMinPhloPrice(), blocked);
    await assert.rejects(blocks.isValidatorActive(), blocked);
    assert.equal(await blocks.getLatestBlockNumber(), 42);
    assert.equal(calls.length, 1);
    await advance(10_000);
    await assert.rejects(session.getSigningParameters("requested"), /shard differs/);
    assert.deepEqual(await session.getSigningParameters("actual"), {
        shardId: "actual", minPhloPrice: 9n, maxPhloLimit: 500n,
    });
});

test("a block read preserves both HTTP and local 429 deadlines", async (t) => {
    const { now, calls } = await setup(t, () => ({
        status: 429, headers: { "Retry-After": "10" }, data: {},
    }));
    const { blocks } = ApiServiceRegistry.getInstance();
    for (const fromResponse of [true, false]) {
        await assert.rejects(blocks.getLatestBlockNumber(), (error: unknown) =>
            error instanceof ReadRateLimitError && error.retryAtMs === now + 10_000 &&
            error.fromResponse === fromResponse);
    }
    assert.equal(calls.length, 1);
});

for (const [hint, pause] of [["Finalized", 1], ["Failed", 35]] as const) {
    test(`a new ${hint} hint gets observer evidence as soon as the pause allows`, async (t) => {
        t.mock.method(Math, "random", () => 0.5);
        let first = true;
        const { client, now, calls, advance } = await setup(t, (url) => {
            if (url.hostname === "queue.test") return { data: { state: first ? "Pending" : hint } };
            if (first) {
                first = false;
                return { data: {}, status: 429, headers: { "Retry-After": String(pause) } };
            }
            return { data: { blockHash: "execution", finalizationState: hint } };
        }, splitOrigins);
        const manager = new TransactionReservationsManager([]);
        t.after(() => manager.close());
        addReservation(manager, now + 2_460_000, { age: 240_000 });
        const ui = client.watchDeploy("deploy", {}, { timeoutMs: 45_000, initialIntervalMs: 30_000 });
        await advance(30_000);
        if (pause > 30) {
            await advance(5_500);
            assert.equal(calls.length, 3);
            await advance(1);
        }
        assert.equal(calls.length, 4);
        assert.equal(calls[3].url.hostname, "alpha.test");
        if (hint === "Failed") await assert.rejects(ui.done, DeployVerdictError);
        else assert.equal((await ui.done).blockHash, "execution");
        assert.equal(manager.has("reservation"), false);
    });
}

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

test("overdue monitor retries spread once after sleep, even across a pause extension", async (t) => {
    let random = 0;
    t.mock.method(Math, "random", () => (random = (random + 53) % 997) / 997);
    const { client, calls, advance, now } = await setup(t);
    const gateway = client.getReadRateLimiter();
    const pause = (seconds: number) => assert.rejects(gateway.runWrite("https://alpha.test/deploy",
        async () => new Response(null, { status: 429, headers: { "Retry-After": String(seconds) } })),
        ReadRateLimitError);
    await pause(10);
    for (let i = 0; i < 20; i++) client.watchDeploy("wake-" + i);
    await advance(9_000);
    await pause(20);
    await advance(3_000);
    assert.equal(calls.length, 0);
    await advance(1_000);
    assert.equal(calls.length, 0);
    await advance(89_000);
    assert.equal(calls.length, 0);
    for (let n = 0; n < 100; n++) await advance(10);
    assert.equal(calls.length, 40);
    assert.ok(new Set(calls.map(({ at }) => at)).size > 10);
    assert.ok(calls.every(({ at }) => at > now + 102_000));
});

test("reopening the client honors an active gateway deadline without reviving its watches", async (t) => {
    const { client, create, now, calls, advance } = await setup(t);
    const old = client.watchDeploy("old");
    await advance(0);
    await assert.rejects(client.getReadRateLimiter().runRead("https://alpha.test/status",
        async () => new Response(null, { status: 429, headers: { "Retry-After": "120" } })),
        ReadRateLimitError);
    await client.close();
    await assert.rejects(old.done, DeployWatchCancelledError);
    const reopened = await create();
    reopened.watchDeploy("new");
    await advance(119_999);
    assert.equal(calls.length, 2);
    await advance(1_001);
    assert.equal(calls.length, 4);
    assert.ok(calls.slice(2).every(({ at, url }) => at > now + 120_000 && url.pathname.endsWith("/new")));
});

test("a 429 on the observer check triggered by a hint gets one timely retry", async (t) => {
    t.mock.method(Math, "random", () => 0.5);
    let reads = 0;
    const { client, now, advance } = await setup(t, (url) => {
        if (url.hostname === "queue.test") {
            return { data: { state: Date.now() === now ? "Pending" : "Finalized" } };
        }
        if (++reads === 1) return { data: {} };
        if (reads === 2) return { data: {}, status: 429, headers: { "Retry-After": "2" } };
        return { data: { blockHash: "execution", finalizationState: "Finalized" } };
    }, splitOrigins);
    const manager = new TransactionReservationsManager([]);
    t.after(() => manager.close());
    addReservation(manager, now + 2_460_000, { age: 240_000 });
    const ui = client.watchDeploy("deploy", {}, { timeoutMs: 45_000 });
    await advance(30_000);
    await advance(2_500);
    assert.equal(reads, 2);
    await advance(1);
    assert.equal(reads, 3);
    assert.equal((await ui.done).blockHash, "execution");
});

test("a reservation takes over both throttled sources from a slow UI watch", async (t) => {
    t.mock.method(Math, "random", () => 0.5);
    const { client, calls, now, advance } = await setup(t, (url) => Date.now() === now
        ? { data: {}, status: 429, headers: { "Retry-After": "8" } }
        : { data: url.pathname.includes("validator") ? { state: "Pending" } : {} });
    const ui = client.watchDeploy("deploy", {}, { intervalMs: 120_000 });
    await advance(2_000);
    const manager = new TransactionReservationsManager([]);
    t.after(() => manager.close());
    addReservation(manager, now + 2_700_000);
    ui.cancel();
    await advance(6_500);
    assert.equal(calls.length, 2);
    await advance(1);
    assert.match(calls[2].url.pathname, /validator/);
    await advance(5_000);
    await advance(2_000);
    assert.match(calls[calls.length - 1].url.pathname, /observer/);
    assert.equal(calls[calls.length - 1].at, now + 15_501);
});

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

for (const wake of [91_000, 176_000, 179_600]) {
    test(`a direct 429 followed by sleep spreads overdue reads at ${wake} ms`, async (t) => {
        let random = 0;
        t.mock.method(Math, "random", () => (random = (random + 53) % 997) / 997);
        const { client, calls, advance, now } = await setup(t);
        const manager = new TransactionReservationsManager([]);
        t.after(() => manager.close());
        for (let i = 0; i < 20; i++) {
            const deployId = "sleep-" + i;
            if (wake > 175_000) addReservation(manager, now + 2_700_000, { deployId });
            client.watchDeploy(deployId);
        }
        await advance(1_000);
        await assert.rejects(client.getReadRateLimiter().runRead("https://alpha.test/status",
            async () => ({ status: 429, headers: { "Retry-After": "10" } })), ReadRateLimitError);
        await advance(wake - 1_000);
        assert.equal(calls.length, 40);
        for (let i = 0; i < 100; i++) await advance(10);
        const resumed = calls.slice(40);
        assert.equal(resumed.length, 40);
        assert.ok(resumed.every(({ at }) => at > now + wake && at < now + 180_000));
        assert.ok(new Set(resumed.map(({ at }) => at)).size > 10);
    });
}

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

test("a throttled validator leaves an independent observer on validator cadence", async (t) => {
    const { client, calls, now, advance } = await setup(t, (url) => url.pathname.includes("validator")
        ? { data: {}, status: 429, headers: { "Retry-After": "120" } }
        : { data: Date.now() === now ? {} : { blockHash: "confirmed", finalizationState: "Finalized" } },
    splitOrigins);
    const ui = client.watchDeploy("deploy", {}, { timeoutMs: 9_000 });
    await advance(4_000);
    await advance(1_000);
    assert.equal(calls.length, 3);
    assert.equal((await ui.done).blockHash, "confirmed");
});

test("a default watch keeps its five-second interval alongside an old reservation", async (t) => {
    const { client, calls, now, advance } = await setup(t);
    const manager = new TransactionReservationsManager([]);
    t.after(() => manager.close());
    addReservation(manager, now + 2_400_000, { age: 300_000 });
    await advance(0);
    const ui = client.watchDeploy("deploy");
    await advance(4_999);
    assert.equal(calls.length, 2);
    await advance(1);
    await advance(5_000);
    assert.deepEqual(calls.map(({ at }) => at - now), [0, 0, 5_000, 5_000, 10_000, 10_000]);
    ui.cancel();
    await advance(29_999);
    assert.equal(calls.length, 6);
    await advance(1);
    assert.equal(calls.length, 7);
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

for (const state of ["Rejected", "Expired"]) {
    test(`final validator check sees ${state} after a short pause`, async (t) => {
        const { now, calls, advance } = await setup(t, (url) => {
            if (!url.pathname.includes("validator")) return { data: {} };
            return Date.now() === now
                ? { data: {}, status: 429, headers: { "Retry-After": "2" } }
                : { data: { state } };
        }, splitOrigins);
        const released: string[] = [];
        const manager = new TransactionReservationsManager([], {
            onReleased: (_, verdict) => released.push(verdict.state),
        });
        t.after(() => manager.close());
        addReservation(manager, now + 20_000, { age: 300_000 });
        await advance(15_000);
        assert.equal(calls.length, 4);
        assert.deepEqual(released, [state]);
    });
}

for (const stalled of [false, true]) {
    test(`paused validator advances final fallback even with stalled observer: ${stalled}`, async (t) => {
        const { now, calls, advance } = await setup(t, (url) => {
            if (url.pathname.includes("validator")) {
                return { data: {}, status: 429, headers: { "Retry-After": "120" } };
            }
            if (stalled && Date.now() > now) return new Promise<Reply>(() => {});
            return { data: {} };
        }, splitOrigins);
        const timers = t.mock.method(globalThis, "setTimeout");
        const manager = new TransactionReservationsManager([]);
        t.after(() => manager.close());
        addReservation(manager, now + 35_000, { age: 300_000 });
        await advance(30_000);
        for (let i = 0; i < 49; i++) await advance(100);
        assert.deepEqual(calls.map(({ at }) => at - now), [0, 0, 30_000]);
        assert.equal(timers.mock.calls.filter(({ arguments: args }) => args[1] === 1).length, 0);
    });
}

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
