import test from "node:test";
import assert from "node:assert/strict";

import type NodeApiAdapter from "@domains/NodeApiAdapter";
import NetworkSession from "@domains/NetworkSession";

test("coalesces concurrent signing and fee requests and retries a missing shard", async () => {
    let reads = 0;
    let shardId: string | undefined;
    const api = {
        async getValidatorApiStatus() {
            reads += 1;
            return { shardId, minPhloPrice: 1 };
        },
    } as NodeApiAdapter;
    const session = new NetworkSession(api);
    await assert.rejects(session.getSigningParameters(), /Missing signing shard/);
    shardId = "testnet";
    const [first, second] = await Promise.all([
        session.getSigningParameters(),
        session.getSigningParameters(),
        session.getPhloBounds(),
    ]);
    assert.equal(first.shardId, shardId);
    assert.equal(second.shardId, shardId);
    assert.equal(reads, 2);
    await assert.rejects(session.getSigningParameters("other"), /differs/);
    assert.equal(reads, 2);
});

test("reuses a configured shard after a successful status without a shard", async () => {
    let reads = 0;
    let status: object = { minPhloPrice: 1 };
    const api = {
        async getValidatorApiStatus() {
            reads += 1;
            return status;
        },
    } as NodeApiAdapter;
    const session = new NetworkSession(api, "named");
    assert.equal((await session.getSigningParameters()).shardId, "named");
    assert.equal((await session.getSigningParameters()).shardId, "named");
    assert.equal(reads, 1);

    await assert.rejects(session.getSigningParameters("other"), /differs/);
    status = { minPhloPrice: 1, shardId: "other" };
    const nextSession = new NetworkSession(api, "named");
    await assert.rejects(nextSession.getSigningParameters(), /differs/);
});

test("retries shard discovery after a failed status read even with cached fees", async () => {
    let status: object | undefined = { minPhloPrice: 1 };
    const api = {
        async getValidatorApiStatus() {
            if (!status) {
                throw new Error("Validator unavailable");
            }
            return status;
        },
    } as NodeApiAdapter;
    const session = new NetworkSession(api, "blue");
    await session.getPhloBounds();
    status = undefined;
    assert.equal((await session.getSigningParameters()).shardId, "blue");
    status = { shardId: "green", minPhloPrice: 2 };
    await assert.rejects(session.getSigningParameters(), /differs/);
});

test("retries shard discovery after the validator returns an array", async () => {
    let status: unknown = { minPhloPrice: 1 };
    const api = { getValidatorApiStatus: async () => status } as NodeApiAdapter;
    const session = new NetworkSession(api, "blue");

    await session.getPhloBounds();
    status = [];
    assert.equal((await session.getSigningParameters()).shardId, "blue");
    status = { shardId: "green", minPhloPrice: 2 };
    await assert.rejects(session.getSigningParameters(), /differs/);
});

test("checks an explicit shard after a fee-only response", async () => {
    let status: object = { minPhloPrice: 1 };
    const api = { getValidatorApiStatus: async () => status } as NodeApiAdapter;
    const session = new NetworkSession(api);

    await session.getPhloBounds();
    status = { minPhloPrice: 1, shardId: "blue" };
    await assert.rejects(
        session.getSigningParameters(42 as unknown as string),
        /Signing shard id must be a string/,
    );
    await assert.rejects(session.getSigningParameters("green"), /differs/);
    assert.equal((await session.getSigningParameters()).shardId, "blue");
});

test("completing shard discovery picks up the validator's fee bounds", async () => {
    let status: object = { minPhloPrice: 1 };
    const api = { getValidatorApiStatus: async () => status } as NodeApiAdapter;
    const session = new NetworkSession(api);

    assert.deepEqual(await session.getPhloBounds(), {
        minPhloPrice: 1n,
        maxPhloLimit: null,
    });
    status = { shardId: "blue", minPhloPrice: 2, maxPhloLimit: 400000 };
    assert.deepEqual(await session.getSigningParameters(), {
        minPhloPrice: 2n,
        maxPhloLimit: 400000n,
        shardId: "blue",
    });
});

test("a fee refresh cannot replace a discovered shard or cache a foreign fee", async () => {
    let status: object | undefined = { shardId: "blue" };
    const api = {
        async getValidatorApiStatus() {
            if (status === undefined) {
                throw new Error("Validator unavailable");
            }
            return status;
        },
    } as NodeApiAdapter;
    const session = new NetworkSession(api);
    assert.equal((await session.getSigningParameters()).shardId, "blue");
    status = { shardId: "green", minPhloPrice: 99 };
    await assert.rejects(session.getSigningParameters(), /differs/);
    assert.equal(await session.getMinPhloPrice(), 1n);
    status = undefined;
    assert.equal(await session.getMinPhloPrice(), 1n);
    await assert.rejects(session.getSigningParameters(), /differs/);
    status = { minPhloPrice: 99 };
    await assert.rejects(session.getSigningParameters(), /differs/);
    status = { shardId: "blue", minPhloPrice: 7 };
    const recovered = await session.getSigningParameters();
    assert.equal(recovered.shardId, "blue");
    assert.equal(recovered.minPhloPrice, 7n);
});
