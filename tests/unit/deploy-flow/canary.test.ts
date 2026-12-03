import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { verify } from "@noble/secp256k1";
import blakejs from "blakejs";
import SignerService from "@services/Signer";
import ValidatorClient from "@domains/ValidatorClient";
import RustNodeApiAdapter from "@domains/NodeApiAdapter/Rust";
import { IApiClients } from "@domains/ApiClientManager";
import { DeployStatus } from "@domains/Deploy";
import { Address } from "@domains/Wallet";
import { createRustTransferDeploy, createRustCheckBalanceDeploy } from "@domains/Deploy/factory/rust";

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
                Buffer.from(SignerService.deployDataProtobufSerialize(vector.request.data)).toString("hex"),
                vector.unsigned_proto_hex,
            );
            const signed = SignerService.finishDeploy(
                vector.request.data,
                Buffer.from(vector.request.deployer, "hex"),
                Buffer.from(vector.request.signature, "hex"),
            );
            assert.equal(Buffer.from(signed.deployDataProtoBase64, "base64").toString("hex"), vector.signed_proto_hex);
            assert.equal(signed.deployId, vector.deploy_id);
            const validator = new ValidatorClient({ baseUrl: "http://127.0.0.1:1" });
            for (const change of [
                { data: { ...signed.data, phloLimit: signed.data.phloLimit + 1 } },
                { deployId: "00" },
                { deployDataProtoBase64: "AA==" },
                { sigAlgorithm: "ed25519" },
            ]) {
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
    const term = createRustTransferDeploy(from, to, (1n << 63n) - 1n);
    assert.ok(term.includes('sender == "from\\""'));
    assert.ok(term.includes('(*deployerId, "to\\"", 9223372036854775807)'));
    assert.ok(term.includes('wallet(`rho:rev:wallet`)'));
    assert.ok(term.includes('deployId!(result)'));
    assert.ok(createRustCheckBalanceDeploy(to).includes('(true, balance) => return!(balance)'));
    for (const amount of [0n, -1n, 1n << 63n]) {
        assert.throws(() => createRustTransferDeploy(from, to, amount));
    }
});

test("success requires a completed execution for the canonical finalized block", async () => {
    let finalization = { state: "Finalized", latest_block_hash: "canonical" };
    let execution: any = { deployId: "signature", status: "ordered" };
    const adapter = new RustNodeApiAdapter({ observer: {
        getDeployFinalization: async () => finalization,
        getDeployExecution: async () => execution,
    } } as unknown as IApiClients);
    const status = async () => (await adapter.getDeployStatus("signature")).status;
    assert.equal(await status(), DeployStatus.INCLUDED_IN_BLOCK);
    execution = { ...execution, status: "executed", blockHash: "canonical", receipt: { outcome: "Completed" } };
    assert.equal(await status(), DeployStatus.FINALIZED);
    execution.blockHash = "other";
    assert.equal(await status(), DeployStatus.INCLUDED_IN_BLOCK);
    execution.blockHash = "canonical";
    for (const outcome of ["NotRun", "UserFailure", "Exhausted", "Conflicted", "Overdrawn", "Voided", "futureOutcome"]) {
        execution.receipt.outcome = outcome;
        assert.equal(await status(), DeployStatus.CHECK_ERROR);
    }
    execution.receipt.outcome = "Completed";
    finalization.state = "Pending";
    assert.equal(await status(), DeployStatus.INCLUDED_IN_BLOCK);
    finalization.state = "Finalized";
    execution.deployId = "different";
    assert.equal(await status(), DeployStatus.CHECK_ERROR);
    execution.deployId = "signature";
    for (const state of ["notRetained", "rejected", "futureState"]) {
        execution.status = state;
        assert.equal(await status(), DeployStatus.CHECK_ERROR);
    }
    execution.status = "executed";
    delete execution.receipt;
    assert.equal(await status(), DeployStatus.CHECK_ERROR);
});
