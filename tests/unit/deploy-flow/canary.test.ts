import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { verify } from "@noble/secp256k1";
import blakejs from "blakejs";
import SignerService from "@services/Signer";
import CanaryNodeApiAdapter from "@domains/NodeApiAdapter/Rust/Canary";
import ValidatorClient from "@domains/ValidatorClient";
import { ReadRateLimitError } from "@services/ReadRateLimiter";
import { createDeployPhlo } from "@fabrics/deployPhlo";
import { createNetworkConfigSnapshot } from "@fabrics/network";
import { NodeApiProfile } from "@domains/NodeApiProfile";
import { IApiClients } from "@domains/ApiClientManager";
import { DeployStatus } from "@domains/Deploy";
import { Address } from "@domains/Wallet";
import { createCanaryTransferDeploy, createCanaryCheckBalanceDeploy } from "@domains/Deploy/factory/canary";

const vectors = JSON.parse(readFileSync(new URL("./canary-signing-vectors.json", import.meta.url), "utf8")).vectors;

for (const vector of vectors) {
    test(`node-derived signature and identity: ${vector.name}`, () => {
        const digest = blakejs.blake2bHex(Buffer.from(vector.unsigned_proto_hex, "hex"), undefined, 32);
        assert.equal(digest, vector.signing_hash_hex);
        assert.equal(verify(vector.request.signature, digest, vector.request.deployer), true);
        assert.equal(vector.deploy_id, vector.request.signature);
        assert.equal(
            Buffer.from(SignerService.priceBytes(vector.request.data.phloPrice)).toString("hex"),
            vector.unsigned_proto_hex.slice(-64),
        );
        if (!vector.wire_only) {
            assert.equal(
                Buffer.from(SignerService.deployDataUint256ProtobufSerialize(vector.request.data)).toString("hex"),
                vector.unsigned_proto_hex,
            );
            const signed = SignerService.finishDeploy(
                vector.request.data,
                Buffer.from(vector.request.deployer, "hex"),
                Buffer.from(vector.request.signature, "hex"),
            );
            assert.equal(Buffer.from(signed.deployDataProtoBase64, "base64").toString("hex"), vector.signed_proto_hex);
            assert.equal(signed.deployId, vector.deploy_id);
            assert.deepEqual(SignerService.canaryDeployRequest(signed), vector.request);
            const validator = new ValidatorClient({ baseUrl: "http://127.0.0.1:1" });
            for (const change of [
                { data: { ...signed.data, phloLimit: signed.data.phloLimit + 1 } },
                { data: { ...signed.data, parameters: [] } },
                { deployId: "00" },
                { deployDataProtoBase64: "AA==" },
                { sigAlgorithm: "ed25519" },
            ]) {
                assert.throws(() => SignerService.canaryDeployRequest({ ...signed, ...change }));
                assert.throws(() => validator.submitDeploy({ ...signed, ...change }));
            }
        }
    });
}

test("prices preserve uint256 precision and refuse truncation", () => {
    assert.deepEqual(SignerService.priceBytes(((1n << 256n) - 1n).toString()), new Uint8Array(32).fill(255));
    for (const invalid of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "01", "-1", "1e2", (1n << 256n).toString()]) {
        assert.throws(() => SignerService.priceBytes(invalid));
    }
});

test("native wallet terms preserve sender authority and bound amounts", () => {
    const from = 'from"' as Address;
    const to = 'to"' as Address;
    const term = createCanaryTransferDeploy(from, to, (1n << 63n) - 1n);
    assert.ok(term.includes('sender == "from\\""'));
    assert.ok(term.includes('(*deployerId, "to\\"", 9223372036854775807)'));
    assert.ok(term.includes('wallet(`rho:rev:wallet`)'));
    assert.ok(term.includes('deployId!(result)'));
    assert.ok(createCanaryCheckBalanceDeploy(to).includes('(true, balance) => return!(balance)'));
    for (const amount of [0n, -1n, 1n << 63n]) {
        assert.throws(() => createCanaryTransferDeploy(from, to, amount));
    }
});

test("success requires a completed execution for the canonical finalized block", async () => {
    let finalization = { state: "Finalized", latest_block_hash: "canonical" };
    let execution: any = { deployId: "signature", status: "ordered" };
    const adapter = new CanaryNodeApiAdapter({ observer: {
        getDeployFinalization: async () => finalization,
        getDeployExecution: async () => execution,
    } } as unknown as IApiClients);
    const status = async () => {
        const direct = (await adapter.getDeployStatus("signature")).status;
        const background = await adapter.getObserverDeployStatus(
            "signature", undefined, { background: true, requireBlockHash: true },
        );
        assert.equal(background.status, direct);
        if (direct === DeployStatus.FINALIZED) {
            assert.equal(background.blockHash, finalization.latest_block_hash);
        }
        return direct;
    };
    assert.equal(await status(), DeployStatus.INCLUDED_IN_BLOCK);
    execution = { ...execution, status: "executed", blockHash: "canonical", receipt: { outcome: "Completed" } };
    assert.equal(await status(), DeployStatus.FINALIZED);
    execution.blockHash = "other";
    assert.equal(await status(), DeployStatus.INCLUDED_IN_BLOCK);
    execution.blockHash = "canonical";
    for (const outcome of ["NotRun", "UserFailure", "Exhausted", "Conflicted", "Overdrawn", "Voided"]) {
        execution.receipt.outcome = outcome;
        assert.equal(await status(), DeployStatus.FAILED);
    }
    execution.receipt.outcome = "futureOutcome";
    assert.equal(await status(), DeployStatus.CHECK_ERROR);
    execution.receipt.outcome = "Completed";
    finalization.state = "Pending";
    assert.equal(await status(), DeployStatus.INCLUDED_IN_BLOCK);
    finalization.state = "Finalized";
    execution.deployId = "different";
    assert.equal(await status(), DeployStatus.CHECK_ERROR);
    execution.deployId = "signature";
    execution.status = "rejected";
    assert.equal(await status(), DeployStatus.REJECTED);
    for (const state of ["notRetained", "futureState"]) {
        execution.status = state;
        assert.equal(await status(), DeployStatus.CHECK_ERROR);
    }
    execution.status = "executed";
    delete execution.receipt;
    assert.equal(await status(), DeployStatus.CHECK_ERROR);
});

test("canary reads preserve cancellation and propagate rate limits to the scheduler", async () => {
    const { signal } = new AbortController();
    const options = { background: true, propagateRateLimit: true };
    const rateLimit = new ReadRateLimitError("observer", Date.now() + 1_000);
    const calls: unknown[][] = [];
    const adapter = new CanaryNodeApiAdapter({ observer: {
        getDeployFinalization: async (...args: unknown[]) => {
            calls.push(args);
            return { state: "Pending" };
        },
        getDeployExecution: async (...args: unknown[]) => {
            calls.push(args);
            throw rateLimit;
        },
    } } as unknown as IApiClients);
    await assert.rejects(adapter.getObserverDeployStatus("id", signal, options), rateLimit);
    assert.deepEqual(calls, [["id", signal, options], ["id", signal, options]]);
});

test("canary settings are opt-in, Rust only, and respect the validator limit", () => {
    const config = {
        ValidatorURL: "", ReadOnlyURL: "", IndexerURL: "",
        nodeApiProfile: NodeApiProfile.SCALA,
    };
    assert.throws(() => createNetworkConfigSnapshot({ ...config, rustCanary: true }), /rustCanary/);
    assert.equal(createDeployPhlo({}, 2n).phloLimit, 500_000);
    assert.equal(createDeployPhlo({}, 2n, null, true).maxPhloCharge, 1_530_000n);
    assert.equal(createDeployPhlo({}, 2n, 123_456n, true).maxPhloCharge, 246_912n);
});
