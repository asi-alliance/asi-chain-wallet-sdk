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

test("accepts a configured shard for older nodes and rejects a conflicting node", async () => {
    let status: object = { minPhloPrice: 1 };
    const api = { getValidatorApiStatus: async () => status } as NodeApiAdapter;
    const session = new NetworkSession(api, "named");
    assert.equal((await session.getSigningParameters()).shardId, "named");
    await assert.rejects(session.getSigningParameters("other"), /differs/);
    status = { minPhloPrice: 1, shardId: "other" };
    await assert.rejects(new NetworkSession(api, "named").getSigningParameters(), /differs/);
});
