import test, { TestContext } from "node:test";
import assert from "node:assert/strict";
import ApiClientManager from "@domains/ApiClientManager";
import ReservationAdapter from "@domains/ReservationAdapter";
import Wallet from "@domains/Wallet";
import CryptoService from "@services/Crypto";
import StorageManager from "@services/StorageManager";
import { ITransactionReservation } from "@domains/Transaction";
import { DEPLOY_PENDING_EXPIRATION_TIME } from "@config/index";
import TransactionReservationsManager from "@services/TransactionReservationsManager";
import { observed, pollingNode } from "../deploy-flow/pollingNode";

const reservation = (ageMs = 0): ITransactionReservation => {
    const created = Date.now() - ageMs;
    return {
        id: "reservation",
        networkId: "test",
        nativeTokenDecimals: 18,
        accountId: "account",
        pendingAmount: "1000",
        expirationTime: created + DEPLOY_PENDING_EXPIRATION_TIME,
        kind: "deploy",
        details: {
            deployId: "id",
            timestamp: new Date(created),
            from: "sender",
        },
    };
};

const setup = (
    t: TestContext,
    validator?: () => unknown,
    observer?: (attempt: number) => unknown,
) => {
    const node = pollingNode(t, validator, observer);
    t.mock.method(
        ApiClientManager.getInstance(),
        "createNetworkContext",
        () => node.context,
    );
    return node;
};

test("a validator failure alone cannot release reserved funds", async (t) => {
    const { advance } = setup(
        t,
        () => ({ state: "Failed" }),
        (attempt) => (attempt === 1 ? {} : observed("Failed")),
    );
    const events: string[] = [];
    const manager = new TransactionReservationsManager([reservation()], {
        watchOptions: { intervalMs: 100 },
        onReleased: (_, verdict) => events.push(verdict.state),
        onFailed: () => events.push("failed"),
        onExpired: () => events.push("expired"),
    });
    await advance(99);
    assert.equal(manager.getAll().length, 1);
    await advance(1);
    assert.equal(manager.getAll().length, 0);
    await advance(DEPLOY_PENDING_EXPIRATION_TIME);
    assert.deepEqual(events, ["Failed"]);
    manager.close();
});

test("a pending Rust reservation uses 151 reads over its full lifetime", async (t) => {
    const { advance, calls } = setup(t);
    const events: string[] = [];
    const manager = new TransactionReservationsManager([reservation()], {
        onExpired: () => events.push("expired"),
        onReleased: () => events.push("released"),
        onConfirmed: () => events.push("confirmed"),
        watchCallbacks: {
            onError: (error) => events.push(error.constructor.name),
        },
        onFailed: () => events.push("failed"),
    });

    let elapsed = 0;
    const expected = { validator: [] as number[], observer: [] as number[] };
    for (const [from, until, validator, observer] of [
        [0, 30, 5, 15],
        [30, 60, 10, 30],
        [60, 180, 15, 30],
        [180, 2700, 30, 60],
    ]) {
        for (let s = from; s < until; s += validator) {
            expected.validator.push(s * 1000);
            if ((s - from) % observer === 0) expected.observer.push(s * 1000);
        }
        if (until === 2700) expected.observer.push(2_695_000);
        while (elapsed < until) {
            await advance(elapsed === 0 ? 0 : 5_000);
            elapsed += 5;
        }
        assert.deepEqual(calls, expected);
    }
    assert.equal(calls.validator.length, 101);
    assert.equal(calls.observer.length, 50);
    await advance(4_999);
    assert.equal(manager.getAll().length, 1);
    await advance(1);
    assert.equal(manager.getAll().length, 0);
    await advance(60_000);
    assert.deepEqual(calls, expected);
    assert.deepEqual(events, ["DeployTimeoutError", "failed", "expired"]);
    manager.close();
});

test("a restored watch uses its age and ignores confirmation after expiry", async (t) => {
    let finish!: (value: unknown) => void;
    const { advance, calls } = setup(t, undefined, (attempt) =>
        attempt === 1
            ? {}
            : new Promise((resolve) => {
                  finish = resolve;
              }),
    );
    const events: string[] = [];
    const manager = new TransactionReservationsManager(
        [reservation(DEPLOY_PENDING_EXPIRATION_TIME - 61_000)],
        {
            onConfirmed: () => events.push("confirmed"),
            onExpired: () => events.push("expired"),
        },
    );
    await advance(5_000);
    await advance(25_000);
    await advance(30_000);
    assert.deepEqual(calls, {
        validator: [0, 30_000, 60_000],
        observer: [0, 60_000],
    });
    await advance(1_000);
    finish(observed("Finalized"));
    await advance(60_000);
    assert.deepEqual(events, ["expired"]);
    assert.equal(manager.getAll().length, 0);
    manager.close();
});

test("2.3.0 recovery preserves the age of a live record and discards an expired one", async (t) => {
    const { context, calls, advance } = setup(t);
    const api = ApiClientManager.getInstance();
    t.mock.method(api, "getNetworkIds", () => ["test"]);
    t.mock.method(api, "getNetwork", () => context);
    const wallet = {
        getSigner: () => ({
            getId: () => "signer",
            resolveDataKey: async () => "test-key",
        }),
    } as unknown as Wallet;

    // SDK 2.3.0 stored an ISO timestamp and a five-minute expiration.
    const record = async (id: string, ageMinutes: number) => {
        const createdAt = Date.now() - ageMinutes * 60_000;
        const data = JSON.stringify({
            accountId: "account",
            nativeTokenDecimals: 18,
            pendingAmount: "1000",
            kind: "deploy",
            expirationTime: createdAt + 300_000,
            details: {
                deployId: id,
                timestamp: new Date(createdAt).toISOString(),
                from: "sender",
            },
        });
        return {
            id,
            createdAt,
            networkId: "test",
            signerId: "signer",
            encryptedData: await CryptoService.encryptWithPassword(
                data,
                "test-key",
            ),
        };
    };
    const records = [await record("live", 4), await record("expired", 6)];
    const deleted: string[] = [];
    t.mock.method(
        StorageManager,
        "getTransactionReservationsBySignerId",
        async () => records,
    );
    t.mock.method(
        StorageManager,
        "deleteTransactionReservation",
        async (id: string) => deleted.push(id),
    );

    const adapter = await ReservationAdapter.create(wallet);
    assert.deepEqual(deleted, ["expired"]);
    assert.equal(
        adapter.getReservation("live").expirationTime,
        records[0].createdAt + DEPLOY_PENDING_EXPIRATION_TIME,
    );
    await advance(5_000);
    await advance(25_000);
    adapter.dispose();
    await advance(60_000);
    assert.deepEqual(calls, { validator: [0, 30_000], observer: [0] });
});

for (const remaining of [59_900, 60_100, 60_500]) {
    test(`a restored watch leaves response time with ${remaining} ms left`, async (t) => {
        const { advance, calls } = setup(
            t,
            () => ({ state: "Finalized" }),
            async () => {
                if (Date.now() - start < 50_000) return {};
                await new Promise((resolve) => setTimeout(resolve, 250));
                return observed("Finalized");
            },
        );
        const start = Date.now();
        const events: string[] = [];
        const manager = new TransactionReservationsManager(
            [reservation(DEPLOY_PENDING_EXPIRATION_TIME - remaining)],
            {
                onConfirmed: () => events.push("confirmed"),
                onExpired: () => events.push("expired"),
                onFailed: () => events.push("failed"),
            },
        );
        await advance(30_000);
        await advance(remaining - 35_000);
        await advance(250);
        await advance(4_750);
        assert.deepEqual(calls.observer, [0, remaining - 5_000]);
        assert.deepEqual(events, ["confirmed"]);
        manager.close();
    });
}

for (const mode of ["offline", "unknown"]) {
    test(`the final observer read covers a concurrent ${mode} validator response`, async (t) => {
        let probes = 0;
        const { advance, calls } = setup(t, async () => {
            if (++probes === 1) return { state: "Finalized" };
            await new Promise((resolve) => setTimeout(resolve, 200));
            if (mode === "offline") throw new Error("offline");
            return { state: "Unknown" };
        });
        const statuses: string[] = [];
        const manager = new TransactionReservationsManager(
            [reservation(DEPLOY_PENDING_EXPIRATION_TIME - 35_100)],
            {
                watchCallbacks: {
                    onStatus: ({ status }) => statuses.push(status),
                },
            },
        );
        await advance(30_000);
        await advance(100);
        await advance(100);
        await advance(4_900);
        assert.deepEqual(calls.observer, [0, 30_100]);
        assert.deepEqual(statuses, ["Deploying", "Deploying"]);
        manager.close();
    });
}

test("a reservation confirms execution visible at 44:10 despite a Pending validator", async (t) => {
    const { advance, calls } = setup(t, undefined, () =>
        Date.now() >= start + 2_650_000 ? observed("Finalized") : {},
    );
    const start = Date.now();
    const events: string[] = [];
    const manager = new TransactionReservationsManager([reservation()], {
        onConfirmed: () => events.push("confirmed"),
        onExpired: () => events.push("expired"),
        onFailed: () => events.push("failed"),
    });
    for (let tick = 0; tick < 539; tick++) await advance(5_000);
    assert.deepEqual(calls.observer.slice(-2), [2_640_000, 2_695_000]);
    assert.equal(manager.getAll().length, 0);
    await advance(5_000);
    assert.deepEqual(events, ["confirmed"]);
    manager.close();
});

test("a reservation can confirm in the last interval after a validator hint", async (t) => {
    const { advance, calls } = setup(
        t,
        () => ({ state: "Finalized" }),
        () => (Date.now() >= start + 40_000 ? observed("Finalized") : {}),
    );
    const start = Date.now();
    const events: string[] = [];
    const manager = new TransactionReservationsManager(
        [reservation(DEPLOY_PENDING_EXPIRATION_TIME - 60_000)],
        {
            onConfirmed: () => events.push("confirmed"),
            onExpired: () => events.push("expired"),
            onFailed: () => events.push("failed"),
        },
    );
    await advance(30_000);
    await advance(25_000);
    await advance(5_000);
    assert.deepEqual(events, ["confirmed"]);
    assert.deepEqual(calls.observer, [0, 55_000]);
    assert.equal(manager.getAll().length, 0);
    manager.close();
});
