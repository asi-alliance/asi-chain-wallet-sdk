import test, { TestContext } from "node:test";
import assert from "node:assert/strict";
import { ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { verify } from "@noble/secp256k1";
import blakejs from "blakejs";

import {
    ApiClientManager,
    Client,
    createRustBondDeploy,
    createRustWithdrawDeploy,
    DeployExecutionError,
    DeployStatus,
    DeploySubmissionRejectedError,
    DeploySubmissionUnknownError,
    DeployTimeoutError,
    DeployVerdictError,
    DomainClosedError,
    IReservedOperationResult,
    NetworkBusyError,
    NodeApiProfile,
    ObserverClient,
    PosResultUnavailableError,
    ReservationActionInProgressError,
    ReservationAdapter,
    TValidatorDeployDetails,
    StorageBusyError,
    UnknownAccountError,
    UnsupportedValidatorOperationError,
    WalletLockedError,
} from "@domains/index";
import { ClientEvent } from "@services/ClientEventBus";
import SignerService, { SignedResult } from "@services/Signer";
import StorageAccessGuard from "@services/StorageAccessGuard";
import StorageManager from "@services/StorageManager";
import { encodeBase16, MAX_UINT256 } from "@utils/index";
import { DEFAULT_PHLO_LIMIT, RequirePassword } from "@config/index";
import { DeployWatchCancelledError, IDeployConfirmedResult } from "@services/DeployStatusPoller";
import PosResultReader from "@services/ValidatorOperation/PosResultReader";
import { createHeldStep, FAKE_NETWORK, sendJson, startFakeNode } from "./fakeNode";

const ASI = 10n ** 18n;
const PRICE = 100_000_000_000n;
const STAKE = 1_000n * ASI;
const PASSWORD = "validator-fixture";
const BLOCK = { blockHash: "canonical", isFinalized: true };
const ACCEPTED = { block: BLOCK, expr: [{ ExprTuple: { data: [{ ExprBool: { data: true } }] } }] };
const FINALIZED = { finalizationState: "Finalized", ...BLOCK, errored: false };

const setup = async (t: TestContext, options: {
    maxPhloLimit?: number;
    nativeTokenDecimals?: number;
    requirePassword?: RequirePassword;
    getDeploy?: (deployId: string) => unknown;
    reply?: (response: ServerResponse) => void | Promise<void>;
} = {}) => {
    const reads: unknown[] = [];
    const node = await startFakeNode({
        status: { shardId: "test", minPhloPrice: PRICE.toString(), maxPhloLimit: options.maxPhloLimit },
        getDeploy: options.getDeploy,
        onDataAtName: (body, response) => {
            reads.push(body);
            if (options.reply) return options.reply(response);
            sendJson(response, ACCEPTED);
        },
    });
    node.setBalance(1_100n * ASI);
    const config = {
        ...node.networksConfig[FAKE_NETWORK],
        nativeTokenDecimals: options.nativeTokenDecimals ?? 18,
    };
    const createClient = () => Client.create({
        networksConfig: {
            Rust: config,
            Scala: {
                ValidatorURL: config.ValidatorURL + "/other",
                ReadOnlyURL: config.ReadOnlyURL + "/other",
                IndexerURL: config.IndexerURL + "/other",
                nodeApiProfile: NodeApiProfile.SCALA,
            },
        },
        storageOptions: { nodeStorageDir: ".tmp/validator-operations" },
        security: { requirePassword: options.requirePassword },
    });
    const client = await createClient();
    t.after(async () => {
        await client.close();
        await node.close();
    });
    await client.clearPersistence();
    const wallet = await client.createPrivateKeyWallet({
        privateKey: client.generatePrivateKey(),
        accountName: "Operator",
    }, PASSWORD);
    const account = wallet.getAccounts()[0];
    const walletId = wallet.getId();
    const target = { walletId, accountId: account.getId() };
    const bond = { ...target, stake: client.toExactAtomicAmount("1000") };
    const signerId = wallet.getSigner().getId();
    const stored = () => StorageManager.getTransactionReservationsBySignerId(signerId);
    if (options.requirePassword !== RequirePassword.EVERY_SIGNATURE) {
        await client.unlockWallet(walletId, PASSWORD);
    }

    return { node, client, createClient, account, target, bond, wallet, signerId, stored, reads };
};

const waitConfirmed = (operation: IReservedOperationResult) =>
    new Promise<IDeployConfirmedResult>((resolve, reject) => {
        operation.subscribe({ onConfirmed: resolve, onError: reject });
    });

// Confirmation starts the background release, which can wait for the storage lock.
const waitForRelease = async (client: Client, walletId: string) => {
    const deadline = performance.now() + 5_000;
    while ((await client.getReservations(walletId)).length) {
        assert.ok(performance.now() < deadline, "Timed out waiting for reservation release");
        await delay(5);
    }
};

const assertSignature = (signed: SignedResult, key: Uint8Array) => {
    assert.equal(signed.deployer, encodeBase16(key));
    const data = SignerService.deployDataUint256ProtobufSerialize(signed.data);
    assert.ok(verify(signed.signature, blakejs.blake2bHex(data, undefined, 32), signed.deployer));
};

const configurePolling = (t: TestContext, timeoutMs?: number) => {
    const manager = ApiClientManager.getInstance();
    const watch = manager.watchDeploy.bind(manager);
    t.mock.method(manager, "watchDeploy", (...args: Parameters<typeof watch>) => {
        const [context, id, callbacks, options, expires] = args;
        return watch(context, id, callbacks, {
            ...options,
            initialIntervalMs: undefined,
            intervalMs: 30,
            timeoutMs: timeoutMs ?? options?.timeoutMs,
        }, expires);
    });
};

test("bond reserves the exact stake and signed fee before submission and restores both after restart", async (t) => {
    const { node, client, target, bond, account, stored, signerId, createClient } = await setup(t);
    const { walletId, accountId } = target;
    const session = ApiClientManager.getInstance().getNetworkSession();
    const parameters = t.mock.method(session, "getSigningParameters");
    const held = node.holdSubmitResponse();
    const request = { ...bond, term: "Nil", deployer: "ignored", kind: "withdraw" };
    const pending = client.bondValidator(request);
    request.stake = 1n;
    try {
        await held.reached;
        const records = await stored();
        assert.equal(records.length, 1);
        assert.ok(records[0].encryptedData);
        assert.ok(!JSON.stringify(records).includes(STAKE.toString()));
        await assert.rejects(client.deploy({ ...target, term: "Nil" }), ReservationActionInProgressError);
    } finally {
        held.release();
    }
    const operation = await pending;
    const [signed] = node.getSubmittedDeploys();
    assertSignature(signed, account.getPublicKey());
    assert.equal(signed.data.term, createRustBondDeploy(STAKE));
    assert.equal(signed.data.phloPrice, PRICE.toString());
    assert.equal(parameters.mock.callCount(), 1);
    assert.equal(signed.data.phloLimit, 10_000_000);
    assert.equal(signed.data.shardId, "test");
    assert.equal(await client.getAvailableBalance(walletId, accountId), 99n * ASI);
    const [transaction] = await client.getTransactionsHistory(walletId, accountId, { sources: ["pending"] });
    assert.equal(transaction.gasCost, "1");
    assert.equal(transaction.deployId, operation.deployId);
    await assert.rejects(client.bondValidator(bond), /Insufficient balance/);

    const waiting = assert.rejects(operation.getPosResult(), DomainClosedError);
    await client.close();
    await waiting;
    await assert.rejects(operation.getPosResult(), DomainClosedError);
    const reopened = await createClient();
    t.after(() => reopened.close());
    const restored = await reopened.openWallet(signerId, PASSWORD);
    const [reservation] = await reopened.getReservations(restored.getId());
    assert.equal(reservation.pendingAmount, String(STAKE + ASI));
    assert.equal(reservation.details.deployId, operation.deployId);
    assert.equal(reservation.details.gasCost, "1");
    assert.equal(await reopened.getAvailableBalance(restored.getId(), accountId), 99n * ASI);
    assert.equal(node.getSubmittedDeploys().length, 1);
});

test("validator signing enforces the profile, account, session, uint256 total and exact balance", async (t) => {
    const { node, client, target, bond, wallet, stored } = await setup(t);
    const sign = t.mock.method(wallet.getSigner(), "sign");
    const [rust, scala] = client.getNetworks();
    wallet.lock();
    client.setNetwork(scala.id);
    await assert.rejects(client.bondValidator(bond, PASSWORD), UnsupportedValidatorOperationError);
    await assert.rejects(client.withdrawValidator(target), UnsupportedValidatorOperationError);
    assert.equal(wallet.isUnlocked(), false);
    client.setNetwork(rust.id);
    for (const stake of [undefined, 1, "1", 0n, -1n, MAX_UINT256 + 1n]) {
        await assert.rejects(client.bondValidator({ ...target, stake: stake as bigint }, PASSWORD), /Bond stake/);
        assert.equal(wallet.isUnlocked(), false);
    }
    await client.unlockWallet(target.walletId, PASSWORD);
    await assert.rejects(client.bondValidator({ ...target, stake: MAX_UINT256 }), /charge exceeds uint256/);
    await assert.rejects(client.withdrawValidator({ ...target, accountId: "missing" }), UnknownAccountError);
    node.setBalance(STAKE + ASI - 1n);
    await assert.rejects(client.bondValidator(bond), /Insufficient balance/);
    assert.equal(sign.mock.callCount(), 0);
    wallet.lock();
    node.setBalance(STAKE + ASI);
    await assert.rejects(client.bondValidator(bond), WalletLockedError);
    await assert.rejects(client.withdrawValidator(target), WalletLockedError);
    assert.equal(node.getSubmittedDeploys().length, 0);
    assert.deepEqual(await stored(), []);
    await client.bondValidator(bond, PASSWORD);
    assert.equal(await client.getAvailableBalance(target.walletId, target.accountId), 0n);
});

test("direct adapter calls reject invalid validator operations before signing", async (t) => {
    const { client, wallet, target, node, stored } = await setup(t);
    const adapter = new ReservationAdapter([]);
    t.after(() => adapter.dispose());
    const sign = t.mock.method(wallet, "signDeploy");

    await assert.rejects(
        adapter.deployValidator(wallet, target.accountId, { kind: "unknown" } as unknown as TValidatorDeployDetails),
        /Unknown validator operation/,
    );
    await assert.rejects(
        adapter.deployValidator(wallet, target.accountId, { kind: "bond", stake: 0n }),
        /Bond stake/,
    );
    client.setNetwork(client.getNetworks()[1].id);
    await assert.rejects(
        adapter.deployValidator(wallet, target.accountId, { kind: "withdraw" }),
        UnsupportedValidatorOperationError,
    );
    assert.equal(sign.mock.callCount(), 0);
    assert.deepEqual(node.getSubmittedDeploys(), []);
    assert.deepEqual(await stored(), []);
});

test("the every-signature policy authorizes a single validator operation without retaining the session", async (t) => {
    const { client, target, wallet, node } = await setup(t, {
        requirePassword: RequirePassword.EVERY_SIGNATURE,
    });
    await client.withdrawValidator(target, PASSWORD);
    assert.equal(wallet.isUnlocked(), false);
    await assert.rejects(client.bondValidator({ ...target, stake: 1n }), WalletLockedError);
    assert.equal(node.getSubmittedDeploys().length, 1);
});

test("the validator identity follows the selected HD account and hidden accounts cannot sign", async (t) => {
    const { client, node } = await setup(t);
    const wallet = await client.createHDWallet(
        { mnemonic: client.generateMnemonic(), accountName: "Root" },
        PASSWORD,
    );
    const walletId = wallet.getId();
    const { account, accountId } = await client.deriveAccount(walletId, "Validator", PASSWORD);
    await client.hideAccount(walletId, accountId);
    await assert.rejects(client.withdrawValidator({ walletId, accountId }, PASSWORD), UnknownAccountError);
    await client.unhideAccount(walletId, accountId);
    await client.bondValidator({ walletId, accountId, stake: STAKE }, PASSWORD);
    assert.equal(node.getSubmittedDeploys().length, 1);
    assertSignature(node.getSubmittedDeploys()[0], account.getPublicKey());
});

test("validator calls respect network precision, caps, explicit shard and wide prices", async (t) => {
    const { node, client, target, bond } = await setup(t, { maxPhloLimit: 700_000, nativeTokenDecimals: 8 });
    assert.equal(bond.stake, 1000n * 10n ** 8n);
    await assert.rejects(client.bondValidator({ ...bond, shardId: "other" }), /shard differs/);
    await assert.rejects(client.withdrawValidator({ ...target, phloLimit: 700_001 }), /node maximum/);
    await assert.rejects(client.bondValidator({ ...bond, phloPrice: PRICE - 1n }), /node minimum/);
    await client.bondValidator(bond);
    const phloPrice = 9_007_199_254_740_993n;
    await client.withdrawValidator({ ...target, phloLimit: 3, phloPrice, shardId: "test" });
    const [first, second] = node.getSubmittedDeploys();
    assert.equal(first.data.phloLimit, 700_000);
    assert.equal(first.data.term, createRustBondDeploy(bond.stake));
    assert.equal(second.data.phloLimit, 3);
    assert.equal(second.data.phloPrice, phloPrice.toString());
    assert.equal(second.data.shardId, "test");
    const reservations = await client.getReservations(target.walletId);
    assert.equal(reservations[0].pendingAmount, String(bond.stake + 700_000n * PRICE));
    assert.equal(reservations[1].pendingAmount, String(3n * phloPrice));
    assert.equal(reservations[1].nativeTokenDecimals, 8);
});

test("an ordinary deploy refused by storage does not announce network activity", async (t) => {
    const { client, target, node } = await setup(t);
    const busy = t.mock.fn();
    client.getEventBus().on(ClientEvent.NETWORK_BUSY_CHANGED, busy);
    await StorageAccessGuard.runExclusive(async () => {
        await assert.rejects(client.deploy({ ...target, term: "Nil" }), StorageBusyError);
    });
    assert.equal(busy.mock.callCount(), 0);
    assert.equal(node.getSubmittedDeploys().length, 0);
});

test("an ordinary deploy cannot follow a network switch while waiting for storage", async (t) => {
    const { client, target, node } = await setup(t);
    const [, other] = client.getNetworks();
    const held = createHeldStep();
    const runShared = StorageAccessGuard.runShared.bind(StorageAccessGuard);
    t.mock.method(StorageAccessGuard, "runShared", async (operation: () => Promise<unknown>) => {
        await held.wait();
        return runShared(operation);
    }, { times: 1 });

    const pending = client.deploy({ ...target, term: "Nil" });
    await held.reached;
    try {
        client.setNetwork(other.id);
    } finally {
        held.release();
    }
    await assert.rejects(pending, /Network changed/);
    assert.equal(node.getSubmittedDeploys().length, 0);
});

test("the signing network is busy while the validator operation waits for storage access", async (t) => {
    const { client, bond, node } = await setup(t);
    const [, other] = client.getNetworks();
    const held = createHeldStep();
    const runShared = StorageAccessGuard.runShared.bind(StorageAccessGuard);
    t.mock.method(StorageAccessGuard, "runShared", async (operation: () => Promise<unknown>) => {
        await held.wait();
        return runShared(operation);
    }, { times: 1 });

    const pending = client.bondValidator(bond);
    await held.reached;
    try {
        assert.throws(() => client.setNetwork(other.id), NetworkBusyError);
    } finally {
        held.release();
        await pending;
    }
    assert.equal(node.getSubmittedDeploys().length, 1);
    client.setNetwork(other.id);
});

test("a bond reads the canonical block on its original observer only once even after a network switch", { timeout: 10000 }, async (t) => {
    let round = 0;
    const { client, bond, reads, node } = await setup(t, {
        getDeploy: (deployId) => {
            round++;
            if (round === 1) return { deployId, blockHash: "fork", finalizationState: "Pending", errored: true };
            if (round === 2) return { deployId, finalizationState: "Finalized" };
            return { deployId, ...FINALIZED };
        },
    });
    configurePolling(t);
    const operation = await client.bondValidator(bond);
    const result = operation.getPosResult();
    assert.equal(operation.getPosResult(), result);
    const hashes: string[] = [];
    const unsubscribe = operation.subscribe({
        onSnapshot: ({ blockHash }) => { if (blockHash) hashes.push(blockHash); },
    });
    const confirmed = waitConfirmed(operation);
    const [rust, other] = client.getNetworks();
    client.setNetwork(other.id);
    assert.deepEqual(await confirmed, { deployId: operation.deployId, blockHash: "canonical" });
    unsubscribe();
    assert.equal(hashes[0], "fork");
    assert.deepEqual(await result, { success: true });
    assert.deepEqual(await operation.getPosResult(), { success: true });
    assert.deepEqual(reads, [{ name: { UnforgDeploy: { data: operation.deployId } }, blockHash: "canonical" }]);
    client.setNetwork(rust.id);
    await waitForRelease(client, bond.walletId);
    assert.equal(node.getSubmittedDeploys().length, 1);
});

test("withdrawal reads and caches a two-element PoS success without resubmitting", async (t) => {
    const { client, target, node, reads } = await setup(t, {
        getDeploy: () => FINALIZED,
        reply: (response) => sendJson(response, {
            block: BLOCK,
            expr: [{ ExprTuple: { data: [{ ExprBool: { data: true } }, {}] } }],
        }),
    });
    const operation = await client.withdrawValidator(target);
    assert.deepEqual(await operation.getPosResult(), { success: true });
    await waitForRelease(client, target.walletId);
    assert.deepEqual(await operation.getPosResult(), { success: true });
    assert.equal(reads.length, 1);
    assert.equal(node.getSubmittedDeploys().length, 1);
});

test("invalid success payloads allow a fresh PoS read without resubmitting", async (t) => {
    const payloads = [{ ExprInt: { data: null } }, { ExprUnexpected: { data: 42 } }];
    const { client, target, node, reads } = await setup(t, {
        getDeploy: () => FINALIZED,
        reply: (response) => {
            const payload = payloads.shift();
            const data = payload
                ? [{ ExprBool: { data: true } }, payload]
                : [{ ExprBool: { data: false } }, { ExprString: { data: "User is not bonded" } }];
            sendJson(response, { block: BLOCK, expr: [{ ExprTuple: { data } }] });
        },
    });
    const operation = await client.withdrawValidator(target);
    await assert.rejects(operation.getPosResult(), PosResultUnavailableError);
    await assert.rejects(operation.getPosResult(), PosResultUnavailableError);
    assert.deepEqual(await operation.getPosResult(), { success: false, reason: "User is not bonded" });
    assert.equal(reads.length, 3);
    assert.equal(node.getSubmittedDeploys().length, 1);
});

test("a late withdrawal verdict preserves the rejection reason after fee-only release", async (t) => {
    const reason = "User is not bonded";
    const held = createHeldStep();
    const { client, target, node, reads, account } = await setup(t, {
        getDeploy: async () => { await held.wait(); return FINALIZED; },
        reply: (response) => sendJson(response, { block: BLOCK, expr: [{ ExprTuple: { data: [
            { ExprBool: { data: false } }, { ExprString: { data: reason } },
        ] } }] }),
    });
    const request = { ...target, stake: STAKE, term: "Nil", kind: "bond" };
    const operation = await client.withdrawValidator(request);
    const [signed] = node.getSubmittedDeploys();
    assertSignature(signed, account.getPublicKey());
    assert.equal(signed.data.term, createRustWithdrawDeploy());
    assert.equal((await client.getReservations(target.walletId))[0].pendingAmount, String(ASI));
    const confirmed = waitConfirmed(operation);
    held.release();
    await confirmed;
    assert.deepEqual(reads, []);
    assert.deepEqual(await operation.getPosResult(), { success: false, reason });
    await waitForRelease(client, target.walletId);
});

test("a finalized deploy cannot confirm withdrawal from an unfinalized block", async (t) => {
    let canonical = false;
    let errored = false;
    const { client, target, node, reads } = await setup(t, {
        getDeploy: (deployId) => ({
            ...FINALIZED, deployId,
            ...(!canonical && { blockHash: "fork", isFinalized: false, errored }),
        }),
    });
    const operation = await client.withdrawValidator(target);
    await waitConfirmed(operation);
    await assert.rejects(operation.getPosResult(), PosResultUnavailableError);
    errored = true;
    await assert.rejects(operation.getPosResult(), PosResultUnavailableError);
    assert.deepEqual(reads, []);
    await waitForRelease(client, target.walletId);
    canonical = true;
    assert.deepEqual(await operation.getPosResult(), { success: true });
    assert.equal(node.getSubmittedDeploys().length, 1);
});

test("a conflicting channel block invalidates the cached hash and allows a fresh verdict", async (t) => {
    let canonical = false;
    const { client, target, node, reads } = await setup(t, {
        getDeploy: (deployId) => ({ ...FINALIZED, deployId, blockHash: canonical ? "canonical" : "fork" }),
        reply: (response) => sendJson(response, canonical ? {
            block: BLOCK,
            expr: [{ ExprTuple: { data: [
                { ExprBool: { data: false } }, { ExprString: { data: "User is not bonded" } },
            ] } }],
        } : { ...ACCEPTED, block: { blockHash: "fork", isFinalized: false } }),
    });
    const operation = await client.withdrawValidator(target);
    await assert.rejects(operation.getPosResult(), PosResultUnavailableError);
    await waitForRelease(client, target.walletId);
    canonical = true;
    const retry = operation.getPosResult();
    assert.equal(operation.getPosResult(), retry);
    assert.deepEqual(await retry, { success: false, reason: "User is not bonded" });
    assert.deepEqual(reads, ["fork", "canonical"].map((blockHash) => ({
        blockHash, name: { UnforgDeploy: { data: operation.deployId } },
    })));
    assert.equal(node.getSubmittedDeploys().length, 1);
});

for (const status of [404, 410]) {
    test(`HTTP ${status} invalidates the PoS block and retry rechecks the same deploy`, async (t) => {
        let missing = true;
        const { client, target, node, reads } = await setup(t, {
            getDeploy: (deployId) => ({
                ...FINALIZED, deployId: deployId.toUpperCase(), blockHash: missing ? "old" : "canonical",
            }),
            reply: (response) => {
                if (!missing) return sendJson(response, ACCEPTED);
                response.writeHead(status);
                response.end();
            },
        });
        const operation = await client.withdrawValidator(target);
        await assert.rejects(operation.getPosResult(), PosResultUnavailableError);
        missing = false;
        assert.deepEqual(await operation.getPosResult(), { success: true });
        assert.deepEqual(reads, ["old", "canonical"].map((blockHash) => ({
            blockHash, name: { UnforgDeploy: { data: operation.deployId } },
        })));
        assert.equal(node.getSubmittedDeploys().length, 1);
    });
}

test("malformed execution metadata cannot produce a PoS verdict", async (t) => {
    let metadata: object = {};
    const { client, bond, reads } = await setup(t, {
        getDeploy: () => ({ ...FINALIZED, ...metadata }),
    });
    for (metadata of [{ errored: "true" }, { isFinalized: "false" }, { systemDeployError: 0 }]) {
        const operation = await client.bondValidator(bond);
        await assert.rejects(operation.getPosResult(), PosResultUnavailableError);
        await assert.rejects(operation.getPosResult(), PosResultUnavailableError);
        await waitForRelease(client, bond.walletId);
    }
    assert.deepEqual(reads, []);
});

test("a confirmation without a hash must recheck the same finalized deploy on the observer", async (t) => {
    let finalizationState = "Pending";
    const { reads } = await setup(t, {
        getDeploy: (deployId) => ({ deployId, finalizationState, blockHash: "canonical" }),
    });
    const { getPosResult: read } = new PosResultReader(
        ApiClientManager.getInstance().getObserverClient(),
        async () => ({ deployId: "abcd", execution: "ok" }),
        new AbortController().signal,
    );
    await assert.rejects(read(), PosResultUnavailableError);
    assert.deepEqual(reads, []);
    finalizationState = "Finalized";
    assert.deepEqual(await read(), { success: true });
    assert.deepEqual(reads, [{ name: { UnforgDeploy: { data: "abcd" } }, blockHash: "canonical" }]);
});

test("a node refusal releases the bond while a lost acknowledgement keeps the full reserve", async (t) => {
    const { node, client, bond, stored } = await setup(t);
    node.setSubmitOutcome({ kind: "refused", status: 400 });
    await assert.rejects(client.bondValidator(bond), DeploySubmissionRejectedError);
    assert.deepEqual(await stored(), []);
    node.setSubmitOutcome({ kind: "dropped" });
    await assert.rejects(client.bondValidator(bond), DeploySubmissionUnknownError);
    assert.equal((await stored()).length, 1);
    assert.equal((await client.getReservations(bond.walletId))[0].pendingAmount, String(STAKE + ASI));
    assert.equal(node.getSubmittedDeploys().length, 2);
});

test("contract results survive unsubscribe and a malformed reply can be read again without submitting", async (t) => {
    const held = createHeldStep();
    let replies = 0;
    const { client, target, node, reads } = await setup(t, {
        getDeploy: async () => { await held.wait(); return FINALIZED; },
        reply: (response) => sendJson(response, ++replies === 1 ? { block: BLOCK, expr: [] } : ACCEPTED),
    });
    const operation = await client.withdrawValidator(target);
    const confirmed = t.mock.fn();
    const unsubscribe = operation.subscribe({ onConfirmed: confirmed });
    const waiting = operation.getPosResult();
    unsubscribe();
    held.release();
    await assert.rejects(waiting, { name: "PosResultUnavailableError", deployId: operation.deployId });
    await waitForRelease(client, target.walletId);
    const polls = node.getDeployStatusReadCount();
    assert.deepEqual(await operation.getPosResult(), { success: true });
    assert.equal(confirmed.mock.callCount(), 0);
    assert.equal(node.getDeployStatusReadCount(), polls);
    assert.equal(reads.length, 2);
    assert.equal(node.getSubmittedDeploys().length, 1);
});

test("HTTP 429 on the deploy channel pauses subsequent reads but never holds the stake", async (t) => {
    const { client, bond, node, reads } = await setup(t, {
        getDeploy: () => FINALIZED,
        reply: (response) => {
            response.writeHead(429, { "Retry-After": "30" });
            response.end();
        },
    });
    const operation = await client.bondValidator(bond);
    for (let attempt = 0; attempt < 2; attempt++) {
        await assert.rejects(operation.getPosResult(), (error) => {
            assert.ok(error instanceof PosResultUnavailableError);
            assert.equal(error.deployId, operation.deployId);
            assert.equal(error.status, 429);
            assert.ok(error.retryAtMs! > Date.now());
            return true;
        });
    }
    assert.equal(reads.length, 1);
    await waitForRelease(client, bond.walletId);
    assert.equal(node.getSubmittedDeploys().length, 1);
});

test("HTTP timeout after confirmation allows another result read", async (t) => {
    let timeout = true;
    const { client, target, node } = await setup(t, {
        getDeploy: () => FINALIZED,
        reply: (response) => {
            if (!timeout) sendJson(response, ACCEPTED);
        },
    });
    const observer = new ObserverClient({
        baseUrl: client.getCurrentNetwork().config.ReadOnlyURL,
        readRateLimiter: client.getReadRateLimiter(),
        axiosConfig: { timeout: 100 },
    });
    t.mock.method(ApiClientManager.getInstance(), "getObserverClient", () => observer);
    const operation = await client.withdrawValidator(target);
    await assert.rejects(operation.getPosResult(), PosResultUnavailableError);
    await waitForRelease(client, target.walletId);
    timeout = false;
    assert.deepEqual(await operation.getPosResult(), { success: true });
    assert.equal(node.getSubmittedDeploys().length, 1);
});

test("closing the client aborts an in-flight HTTP result read after release", { timeout: 5000 }, async (t) => {
    const step = createHeldStep();
    const { client, bond, stored } = await setup(t, {
        getDeploy: () => FINALIZED,
        reply: step.wait,
    });
    const operation = await client.bondValidator(bond);
    const waiting = assert.rejects(operation.getPosResult(), DomainClosedError);
    try {
        await step.reached;
        while ((await stored()).length) await delay(5);
        await client.close();
        await waiting;
    } finally {
        step.release();
    }
});

test("execution errors are distinct from PoS rejections even for a late caller", async (t) => {
    let error: object = { errored: true };
    const { client, target, reads } = await setup(t, {
        getDeploy: () => ({ ...FINALIZED, ...error }),
    });
    for (error of [{ errored: true }, { systemDeployError: "execution failed" }]) {
        const operation = await client.withdrawValidator(target);
        await waitConfirmed(operation);
        await assert.rejects(operation.getPosResult(), DeployExecutionError);
    }
    assert.deepEqual(reads, []);
    await waitForRelease(client, target.walletId);
});

test("terminal observer failure rejects getPosResult with the existing verdict", async (t) => {
    const { client, bond, reads } = await setup(t, {
        getDeploy: () => ({ blockHash: "failed", finalizationState: DeployStatus.FAILED }),
    });
    const operation = await client.bondValidator(bond);
    await assert.rejects(operation.getPosResult(), (error) => {
        assert.ok(error instanceof DeployVerdictError);
        assert.equal(error.state, DeployStatus.FAILED);
        return true;
    });
    assert.deepEqual(reads, []);
    assert.deepEqual(await client.getReservations(bond.walletId), []);
});

const holdVerdictDeletion = async (t: TestContext) => {
    const { client, target, stored } = await setup(t, {
        getDeploy: () => ({ blockHash: "failed", finalizationState: DeployStatus.FAILED }),
    });
    const deletion = createHeldStep();
    const remove = StorageManager.deleteTransactionReservation.bind(StorageManager);
    const deletionMock = t.mock.method(StorageManager, "deleteTransactionReservation", async (id: string) => {
        await deletion.wait();
        return remove(id);
    });
    const operation = await client.withdrawValidator(target);
    await deletion.reached;
    t.after(deletion.release);
    return { client, target, stored, operation, deletion, finished: deletionMock.mock.calls[0].result };
};

test("a late PoS waiter receives the verdict only after storage deletion", { timeout: 5000 }, async (t) => {
    const { operation, stored, deletion } = await holdVerdictDeletion(t);
    let reported = false;
    const waiting = assert.rejects(operation.getPosResult(), DeployVerdictError).then(() => {
        reported = true;
    });
    try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(reported, false);
    } finally {
        deletion.release();
    }
    await waiting;
    assert.deepEqual(await stored(), []);
});

test("closing a wallet settles PoS waiters during verdict deletion", { timeout: 5000 }, async (t) => {
    const { operation, client, target, deletion, finished } = await holdVerdictDeletion(t);
    const waiting = assert.rejects(operation.getPosResult(), DomainClosedError);
    client.closeWallet(target.walletId);
    deletion.release();
    await finished;
    await waiting;
});

test("a monitor timeout keeps the full bond and never reads a different deploy's channel", async (t) => {
    const { client, bond, reads, node, stored } = await setup(t, {
        getDeploy: () => ({ ...FINALIZED, deployId: "other" }),
    });
    configurePolling(t, 120);
    const operation = await client.bondValidator(bond);
    await assert.rejects(operation.getPosResult(), DeployTimeoutError);
    assert.equal((await client.getReservations(bond.walletId))[0].pendingAmount, String(STAKE + ASI));
    assert.equal((await stored()).length, 1);
    assert.deepEqual(reads, []);
    assert.equal(node.getSubmittedDeploys().length, 1);
});

test("manually removing a pending reservation settles its PoS waiter", async (t) => {
    const { client, target } = await setup(t);
    const operation = await client.withdrawValidator(target);
    const waiting = assert.rejects(operation.getPosResult(), DeployWatchCancelledError);
    const [reservation] = await client.getReservations(target.walletId);
    await client.removeTransactionReservation(target.walletId, reservation.id);
    await waiting;
});

test("manual deploy of a bond term and ordinary transfers keep their standard budgets without PoS reads", async (t) => {
    const { client, target, account, node, reads } = await setup(t);
    const term = createRustBondDeploy(STAKE);
    const deploy = await client.deploy({ ...target, term });
    const transfer = await client.transfer({ ...target, amount: ASI, to: account.getAddress() });
    assert.ok(!("getPosResult" in deploy));
    assert.ok(!("getPosResult" in transfer));
    for (const signed of node.getSubmittedDeploys()) assert.equal(signed.data.phloLimit, DEFAULT_PHLO_LIMIT);
    const gasCost = BigInt(DEFAULT_PHLO_LIMIT) * PRICE;
    const pending = await client.getReservations(target.walletId);
    assert.deepEqual(pending.map((reservation) => reservation.pendingAmount), [String(gasCost), String(ASI + gasCost)]);
    assert.deepEqual(reads, []);
});
