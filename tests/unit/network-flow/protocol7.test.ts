import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";

import Client from "@domains/Client";
import { NodeApiProfile } from "@domains/NodeApiProfile";
import { Protocol7Client, type Protocol7Config, type Protocol7Transfer } from "@services/Protocol7Client";
import { isLatestBlockRequest, readBody, sendJson } from "../reservation-flow/fakeNode";

const genesis = "aa".repeat(32);
const ordered = "bb".repeat(32);
const later = "cc".repeat(32);
const original = "ab".repeat(70);
const asi = 10n ** 18n;
const network = { networkId: "fixture", shardId: "root" };
const status = {
    ...network, isReady: true, casperProtocolVersion: 7, accountingAuthorityVersion: 8,
    nativeTokenDecimals: 18, nativeTokenSymbol: "ASI", minPhloPrice: "1", maxPhloLimit: 50_000,
};
const block = (blockHash: string, blockNumber: number) => ({
    blockHash, blockNumber, isFinalized: true,
});
const state = (blockHash: string, expr: unknown[]) => ({ block: { blockHash }, expr });
const receipt = {
    deployId: original, blockHash: ordered, status: "executed", rejection: null,
    receipt: { outcome: "Completed", commPhlo: 4, computePhlo: 3100, eventCount: 3 },
};
const orderPath = `/api/block/${ordered}?view=summary`;
const receiptPath = `/api/deploy/offered/${original}/receipt`;
const pollPath = `/validator/api/deploy-finalization-status/${original}`;
const latestPath = "/api/last-finalized-block?view=summary";
const submitPath = "/validator/api/deploy";
const balancePath = "/api/explore-deploy-by-block-hash";
const dataPath = "/api/data-at-name-by-block-hash";
const validator = { ...status, isValidator: true, isReadOnly: false };
const observer = { ...status, isValidator: false, isReadOnly: true };
const balanceReply = (data: unknown) => state(later, [{ ExprBigInt: { data } }]);
const reply = (data: unknown) => state(later, [{ ExprBool: { data } }]);

let client: Client;
let config: Protocol7Config;
let payments: Protocol7Client;
let payment: Protocol7Transfer;
let replies: Record<string, unknown>;
let persisted: string | undefined;
let postBehavior: "accept" | "disconnect" | "mismatch" | "redirect";
const calls: { url: string; body: any; savedId?: string }[] = [];
const submissions = () => calls.filter(({ url }) => url === submitPath);

const server = http.createServer(async (req, res) => {
    const url = req.url!;
    const raw = await readBody(req);
    const body = raw && JSON.parse(raw);
    calls.push({ url, body, savedId: persisted });
    if (url === submitPath && req.method === "POST") {
        if (postBehavior === "disconnect") return res.destroy();
        if (postBehavior === "redirect") {
            res.writeHead(307, { location: submitPath });
            return res.end();
        }
        const id = postBehavior === "accept" ? body.signature : original;
        return sendJson(res, `Success!\nDeployId is: ${id}`);
    }
    if (isLatestBlockRequest(url)) {
        return sendJson(res, [{ blockInfo: block(later, 43) }]);
    }
    if (url === balancePath && typeof replies[url] === "string") {
        return res.end(replies[url]);
    }
    if (url in replies) return sendJson(res, replies[url]);
    res.writeHead(404);
    res.end();
});

test.before(async () => {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const observerUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const validatorUrl = `${observerUrl}/validator`;
    config = { ...network, observerUrl, validatorUrl, genesisHash: genesis };
    payments = new Protocol7Client(config);
    client = await Client.create({
        defaultNetwork: "Fixture",
        networksConfig: {
            Fixture: {
                shardId: network.shardId, nodeApiProfile: NodeApiProfile.RUST,
                ReadOnlyURL: observerUrl, ValidatorURL: validatorUrl,
                IndexerURL: `${observerUrl}/v1/graphql`, nativeTokenDecimals: 18,
            },
        },
        storageOptions: { nodeStorageDir: ".tmp/protocol7" },
    });
    const password = "fixture-wallet-password";
    const wallet = await client.createPrivateKeyWallet({
        privateKey: client.generatePrivateKey(), accountName: "Fixture",
    }, password);
    await client.unlockWallet(wallet.getId(), password);
    const account = wallet.getAccounts()[0];
    payment = {
        walletId: wallet.getId(), accountId: account.getId(), to: account.getAddress(),
        amount: 1n, onSigned: async id => { persisted = id; },
    };
});

test.beforeEach(() => {
    calls.length = 0;
    persisted = undefined;
    postBehavior = "accept";
    replies = {
        "/api/status": observer,
        "/validator/api/status": validator,
        "/api/blocks/0/0": [{ blockInfo: block(genesis, 0) }],
        "/validator/api/blocks/0/0": [block(genesis, 0)],
        [latestPath]: { blockInfo: block(later, 43) },
        [balancePath]: balanceReply((101n * asi).toString()),
        [pollPath]: { state: "Finalized", latest_block_hash: ordered, rejection_count: 0 },
        [receiptPath]: receipt,
        [orderPath]: block(ordered, 42),
        [dataPath]: reply(true),
    };
});

test.after(async () => {
    await client?.clearPersistence();
    await client?.close();
    server.close();
});

test("balance is a single, exact uint256 at the requested finalized hash", async () => {
    replies[balancePath] = JSON.stringify(balanceReply("raw")).replace('"raw"', "100000000000000000001");
    assert.equal(await payments.getBalance(payment.to), 100n * asi + 1n);
    const { body } = calls.find(call => call.url === balancePath)!;
    assert.equal(body.blockHash, later);
    assert.equal(body.usePreStateHash, false);
    assert.match(body.term, /rho:rev:wallet/);
    for (const invalid of [
        balanceReply(-1), balanceReply("1e4"), balanceReply("1.0"),
        balanceReply((1n << 256n).toString()), state(later, []),
        state(later, [1, 2]), state(ordered, [{ ExprInt: { data: 4 } }]),
    ]) {
        replies[balancePath] = invalid;
        await assert.rejects(payments.getBalance(payment.to));
    }
    replies[latestPath] = { ...block(later, 43), isFinalized: false };
    await assert.rejects(payments.getBalance(payment.to), /finality/);
});

test("real SDK signer preserves prices, wide native amounts and the ID before broadcast", async () => {
    for (const [amount, price] of [
        [1n, 1n], [25n * asi, 1n], [100n * asi, 1n], [10n * asi, 100_000_000_000n],
    ]) {
        const sdk = new Protocol7Client({ ...config, phloPrice: price });
        const allowance = await sdk.getFeeAllowance();
        assert.equal(allowance, 20_000n * price);
        replies[balancePath] = balanceReply((amount + allowance).toString());
        const result = await sdk.send(client, { ...payment, amount });
        assert.equal(result.status, "pending");
        const { body, savedId } = submissions().at(-1)!;
        assert.equal(result.deployId, savedId);
        assert.equal(body.signature, savedId);
        assert.equal(body.data.phloPrice, price.toString());
        assert.equal(body.data.phloLimit, 20_000);
        assert.equal(body.data.shardId, "root");
        assert.ok(body.data.term.includes(`(*sender, "${payment.to}", ${amount}n)`));
        assert.match(body.data.term, /rho:system:deployId/);
        assert.match(body.data.term, /result!\(false\)/);
    }
    assert.equal(submissions().length, 4);
});

test("profile and full genesis checks on both routes fail before signing", async () => {
    for (const prefix of ["", "/validator"]) {
        const path = `${prefix}/api/status`;
        const actual = prefix ? validator : observer;
        for (const mismatch of [
            { isReady: false }, { isValidator: !actual.isValidator },
            { isReadOnly: !actual.isReadOnly }, { casperProtocolVersion: 6 },
            { accountingAuthorityVersion: 7 }, { nativeTokenSymbol: "OTHER" },
            { nativeTokenDecimals: 8 }, { networkId: "other" }, { shardId: "other" },
        ]) {
            replies[path] = { ...actual, ...mismatch };
            await assert.rejects(payments.send(client, payment), /profile/);
        }
        replies[path] = actual;
        const zero = `${prefix}/api/blocks/0/0`;
        for (const wrong of [block(later, 0), block(genesis.slice(0, 60), 0), block(genesis, 1)]) {
            replies[zero] = [wrong];
            await assert.rejects(payments.send(client, payment), /hash|Genesis/);
        }
        replies[zero] = [block(genesis, 0)];
    }
    const mismatch = new Protocol7Client({ ...config, validatorUrl: config.observerUrl });
    await assert.rejects(mismatch.send(client, payment), /Wallet network/);
    assert.equal(persisted, undefined);
    assert.equal(submissions().length, 0);
});

test("enforces the cap, minimum, uint64 fee bound and exact available balance", async () => {
    replies["/validator/api/status"] = { ...validator, minPhloPrice: "10", maxPhloLimit: 1000 };
    assert.equal(await payments.getFeeAllowance(), 10_000n);
    for (const invalid of [
        { phloPrice: 9n }, { phloLimit: 1001 }, { phloLimit: 0 },
        { phloLimit: 1.5 }, { phloPrice: 1n << 63n },
    ]) {
        await assert.rejects(new Protocol7Client({ ...config, ...invalid }).send(client, payment));
    }
    for (const invalid of [{ amount: 0n }, { amount: 1n << 256n }, { to: 'invalid"' }]) {
        await assert.rejects(payments.send(client, { ...payment, ...invalid }));
    }
    replies[balancePath] = balanceReply((100n * asi + 9_999n).toString());
    await assert.rejects(payments.send(client, { ...payment, amount: 100n * asi }), /Insufficient/);
    assert.equal(persisted, undefined);
    assert.equal(submissions().length, 0);
});

test("persistence failure aborts before POST and uncertain replies never resubmit", async () => {
    await assert.rejects(payments.send(client, {
        ...payment, onSigned: async () => { throw new Error("storage"); },
    }), /storage/);
    assert.equal(submissions().length, 0);
    for (const behavior of ["disconnect", "redirect", "mismatch"] as const) {
        postBehavior = behavior;
        const result = await payments.send(client, payment);
        assert.equal(result.status, "unknown");
        assert.equal(result.deployId, persisted);
        const poll = await payments.reconcile(result.deployId);
        assert.equal(poll.status, "pending");
        assert.equal(poll.deployId, result.deployId);
    }
    assert.equal(submissions().length, 3);
});

test("only Completed and a positive later finalized channel reply prove payment", async () => {
    assert.deepEqual(await payments.reconcile(original), {
        deployId: original, orderingHash: ordered, finalizedHash: later, status: "confirmed",
    });
    assert.deepEqual(calls.find(call => call.url === dataPath)?.body, {
        name: { UnforgDeploy: { data: original } }, blockHash: later, usePreStateHash: false,
    });
    for (const [path, answer, expected] of [
        [pollPath, { state: "Pending" }, "pending"],
        [pollPath, { state: "Expired" }, "failed"],
        [receiptPath, { ...receipt, deployId: "ff".repeat(70) }, "unknown"],
        [receiptPath, { ...receipt, rejection: {} }, "unknown"],
        [receiptPath, { ...receipt, blockHash: later }, "unknown"],
        [receiptPath, { ...receipt, status: "ordered" }, "pending"],
        [receiptPath, { ...receipt, status: "notRetained", receipt: null }, "unknown"],
        [receiptPath, { ...receipt, receipt: { outcome: "Completed" } }, "unknown"],
        [orderPath, block(genesis, 0), "unknown"],
        [latestPath, block(ordered, 42), "pending"],
        [latestPath, block(later, 41), "pending"],
        [latestPath, { ...block(later, 43), isFinalized: false }, "unknown"],
        [dataPath, reply(false), "failed"],
        [dataPath, reply("true"), "unknown"],
        [dataPath, state(later, []), "pending"],
        [dataPath, state(ordered, [{ ExprBool: { data: true } }]), "unknown"],
    ] as const) {
        const current = replies[path];
        replies[path] = answer;
        assert.equal((await payments.reconcile(original)).status, expected, path);
        replies[path] = current;
    }
    for (const outcome of ["Exhausted", "UserFailure", "Conflicted", "Overdrawn", "Voided", "NotRun"]) {
        replies[receiptPath] = { ...receipt, receipt: { ...receipt.receipt, outcome } };
        assert.equal((await payments.reconcile(original)).status, outcome === "NotRun" ? "pending" : "failed");
    }
    await assert.rejects(payments.reconcile("../other"), /deploy ID/);
    assert.equal(submissions().length, 0);
});
