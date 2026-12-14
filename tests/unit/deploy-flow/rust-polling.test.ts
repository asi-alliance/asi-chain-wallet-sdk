import test from "node:test";
import assert from "node:assert/strict";
import { DeployStatus } from "@domains/Deploy";
import { DeployVerdictError } from "@domains/CustomError";
import DeployStatusPoller from "@services/DeployStatusPoller";
import { flush, observed, pollingNode } from "./pollingNode";

for (const state of ["Finalized", "Failed"]) {
    test(`validator ${state} needs observer evidence of execution`, async (t) => {
        const { context, advance } = pollingNode(
            t,
            () => ({ state }),
            (attempt) =>
                [{}, observed("Unknown"), observed(state)][attempt - 1],
        );
        const seen: DeployStatus[] = [];
        const handle = new DeployStatusPoller(context).watch(
            "id",
            { onStatus: ({ status }) => seen.push(status) },
            { intervalMs: 100 },
        );
        await advance(100);
        assert.deepEqual(seen, [
            DeployStatus.DEPLOYING,
            DeployStatus.INCLUDED_IN_BLOCK,
        ]);
        await advance(100);
        if (state === "Failed") {
            await assert.rejects(handle.done, DeployVerdictError);
        } else {
            assert.deepEqual(await handle.done, { deployId: "id" });
        }
        assert.deepEqual(seen, [
            DeployStatus.DEPLOYING,
            DeployStatus.INCLUDED_IN_BLOCK,
            state,
        ]);
    });
}

for (const first of ["validator", "observer"]) {
    test(`first terminal answer from ${first} wins a conflict once`, async (t) => {
        let release!: () => void;
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        const { context, calls, advance } = pollingNode(
            t,
            async () => {
                if (first !== "validator") await held;
                return { state: "Rejected", detail: "queue" };
            },
            async () => {
                if (first !== "observer") await held;
                return observed("Finalized");
            },
        );
        const events: string[] = [];
        const handle = new DeployStatusPoller(context).watch("id", {
            onStatus: ({ status }) => events.push(status),
            onVerdict: ({ detail }) => events.push(String(detail)),
            onError: () => events.push("error"),
            onConfirmed: () => events.push("confirmed"),
        });
        await flush();
        const expected =
            first === "validator"
                ? ["Rejected", "queue", "error"]
                : ["Finalized", "confirmed"];
        assert.deepEqual(events, expected);
        release();
        await advance(200_000);
        assert.deepEqual(events, expected);
        assert.deepEqual(calls, { validator: [0], observer: [0] });
        await handle.done.catch(() => undefined);
    });
}

test("Rust watch distinguishes missing deploys from endpoint errors", async (t) => {
    const { context, advance } = pollingNode(
        t,
        () => ({ state: "Unknown" }),
        (attempt) => {
            const error =
                attempt === 1 ? "deploy_not_found" : "endpoint_not_found";
            throw Object.assign(new Error("HTTP 404"), {
                isAxiosError: true,
                response: { status: 404, data: { error } },
            });
        },
    );
    const seen: DeployStatus[] = [];
    const handle = new DeployStatusPoller(context).watch(
        "id",
        { onStatus: ({ status }) => seen.push(status) },
        { intervalMs: 100 },
    );
    await advance(100);
    handle.cancel();
    assert.deepEqual(seen, [DeployStatus.DEPLOYING, DeployStatus.CHECK_ERROR]);
});
