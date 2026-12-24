import test from "node:test";
import assert from "node:assert/strict";
import { DeployStatus } from "@domains/Deploy";
import { NodeApiProfile } from "@domains/NodeApiProfile";
import { DeployTimeoutError, DeployVerdictError } from "@domains/CustomError";
import DeployStatusPoller from "@services/DeployStatusPoller";
import { flush, observed, pollingNode } from "./pollingNode";

const adaptive = { initialIntervalMs: 5_000 };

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

for (const [mode, options] of Object.entries({ fixed: {}, adaptive })) {
    test(`${mode}: a late confirmation cannot beat a delayed timeout`, async (t) => {
        const { context, advance } = pollingNode(t, undefined, () =>
            observed("Finalized"),
        );
        const statuses: DeployStatus[] = [];
        const handle = new DeployStatusPoller(context).watch(
            "id",
            { onStatus: ({ status }) => statuses.push(status) },
            { ...options, timeoutMs: 10_000 },
        );

        // Let the response settle after the deadline but before timers run.
        t.mock.timers.setTime(Date.now() + 11_000);
        await advance(0);
        await assert.rejects(handle.done, DeployTimeoutError);
        assert.deepEqual(statuses, []);
    });

    for (const first of ["validator", "observer"]) {
        test(`${mode}: first terminal answer from ${first} wins once`, async (t) => {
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
            }, options);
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

for (const state of ["Finalized", "Failed"]) {
    test(`a new ${state} hint triggers one immediate observer read`, async (t) => {
        const { context, advance, calls } = pollingNode(t, (attempt) => ({
            state: attempt === 1 ? "Pending" : state,
        }));
        const handle = new DeployStatusPoller(context).watch("id", {}, adaptive);
        await advance(5_000);
        assert.deepEqual(calls.observer, [0, 5_000]);
        await advance(5_000);
        assert.deepEqual(calls.observer, [0, 5_000]);
        await advance(5_000);
        assert.deepEqual(calls.observer, [0, 5_000, 15_000]);
        handle.cancel();
    });
}

test("a hint joins an in-flight observer read while the queue can still reject", async (t) => {
    const { context, advance, calls } = pollingNode(
        t,
        (attempt) => ({
            state: ["Pending", "Failed", "Rejected"][attempt - 1],
        }),
        () => new Promise(() => {}),
    );
    const handle = new DeployStatusPoller(context).watch("id", {}, adaptive);
    await advance(5_000);
    await advance(5_000);
    await assert.rejects(handle.done, DeployVerdictError);
    assert.deepEqual(calls, { validator: [0, 5_000, 10_000], observer: [0] });
});

for (const mode of ["offline", "stalled", "unknown"]) {
    test(`observer continues at the primary cadence when the validator is ${mode}`, async (t) => {
        const { context, advance, calls } = pollingNode(
            t,
            () => {
                if (mode === "offline") throw new Error("unavailable");
                if (mode === "stalled") return new Promise(() => {});
                return { state: "unknown" };
            },
            (attempt) => (attempt === 3 ? observed("Finalized") : {}),
        );
        const handle = new DeployStatusPoller(context).watch("id", {}, adaptive);
        await advance(5_000);
        await advance(5_000);
        assert.deepEqual(await handle.done, { deployId: "id" });
        assert.deepEqual(calls.observer, [0, 5_000, 10_000]);
        assert.deepEqual(
            calls.validator,
            mode === "stalled" ? [0] : calls.observer,
        );
    });
}

test("a delayed timer skips missed ticks and preserves the default deadline", async (t) => {
    const { context, advance, calls } = pollingNode(t);
    const handle = new DeployStatusPoller(context).watch("id", {}, adaptive);
    await advance(123_000);
    await advance(15_000);
    await advance(15_000);
    await advance(15_000);
    await advance(12_000);
    await assert.rejects(handle.done, DeployTimeoutError);
    assert.deepEqual(calls, {
        validator: [0, 123_000, 138_000, 153_000, 168_000],
        observer: [0, 123_000, 153_000],
    });
});

test("cancel ignores an outstanding validator hint and stops both timers", async (t) => {
    let release!: (value: unknown) => void;
    const { context, advance, calls } = pollingNode(
        t,
        () =>
            new Promise((resolve) => {
                release = resolve;
            }),
    );
    const events: string[] = [];
    const handle = new DeployStatusPoller(context).watch("id", {
        onError: () => events.push("error"),
        onStatus: ({ status }) => events.push(status),
    }, adaptive);
    await flush();
    handle.cancel();
    release({ state: "Finalized" });
    await advance(200_000);
    assert.deepEqual(calls, { validator: [0], observer: [0] });
    assert.deepEqual(events, []);
});

test("a delayed queue rejection supersedes the paired interim status", async (t) => {
    const { context, advance } = pollingNode(t, async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return { state: "Rejected" };
    });
    const events: string[] = [];
    const handle = new DeployStatusPoller(context).watch("id", {
        onStatus: ({ status }) => events.push(status),
        onError: (error) => events.push(error.constructor.name),
    });
    await advance(99);
    assert.deepEqual(events, []);
    await advance(1);
    await assert.rejects(handle.done, DeployVerdictError);
    assert.deepEqual(events, ["Rejected", "DeployVerdictError"]);
});

test("a delayed hint refreshes the observer once despite a custom interval", async (t) => {
    const { context, advance, calls } = pollingNode(t, async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return { state: "Failed" };
    });
    const events: DeployStatus[] = [];
    const handle = new DeployStatusPoller(context).watch(
        "id",
        { onStatus: ({ status }) => events.push(status) },
        { initialIntervalMs: 70_000 },
    );
    await advance(100);
    assert.deepEqual(calls.observer, [0, 100]);
    assert.deepEqual(events, [DeployStatus.DEPLOYING]);
    await advance(69_900);
    await advance(100);
    handle.cancel();
    assert.deepEqual(calls.observer, [0, 100, 70_000]);
    assert.deepEqual(events, [DeployStatus.DEPLOYING, DeployStatus.DEPLOYING]);
});

test("explicit interval applies to both sources, independent of the timeout", async (t) => {
    const { context, advance, calls } = pollingNode(t);
    const handle = new DeployStatusPoller(context).watch(
        "id",
        {},
        {
            intervalMs: 70_000,
            timeoutMs: 75_000,
        },
    );
    await advance(30_000);
    await advance(40_000);
    await advance(5_000);
    await assert.rejects(handle.done, DeployTimeoutError);
    assert.deepEqual(calls, { validator: [0, 70_000], observer: [0, 70_000] });
});

test("the final check preserves an explicit read before the deadline", async (t) => {
    const { context, calls, advance } = pollingNode(t, undefined, () =>
        Date.now() >= start + 20_000 ? observed("Finalized") : {},
    );
    const start = Date.now();
    const handle = new DeployStatusPoller(context).watch(
        "id",
        {},
        { intervalMs: 10_000, timeoutMs: 24_000 },
    );
    await advance(10_000);
    await advance(9_000);
    await advance(1_000);
    await advance(4_000);
    assert.deepEqual(calls.observer, [0, 10_000, 20_000]);
    assert.deepEqual(calls.validator, calls.observer);
    assert.deepEqual(await handle.done, { deployId: "id" });
});

for (const state of ["Pending", "Rejected"]) {
    test(`a stalled fallback keeps the first block observation pending a delayed ${state}`, async (t) => {
        const { context, calls, advance } = pollingNode(
            t,
            async () => {
                await new Promise((resolve) => setTimeout(resolve, 600));
                return { state };
            },
            (attempt) =>
                attempt === 1 ? observed("Pending") : new Promise(() => {}),
        );
        const seen: DeployStatus[] = [];
        const handle = new DeployStatusPoller(context).watch(
            "id",
            { onStatus: ({ status }) => seen.push(status) },
            { initialIntervalMs: 500, timeoutMs: 900 },
        );
        await advance(500);
        assert.deepEqual(calls.observer, [0, 500]);
        assert.deepEqual(seen, []);
        await advance(100);
        await advance(300);
        if (state === "Rejected") {
            await assert.rejects(handle.done, DeployVerdictError);
            assert.deepEqual(seen, [DeployStatus.REJECTED]);
        } else {
            await assert.rejects(handle.done, DeployTimeoutError);
            assert.deepEqual(seen, [DeployStatus.INCLUDED_IN_BLOCK]);
        }
    });
}

test("a completed fallback supersedes the held status without replay", async (t) => {
    const { context, advance } = pollingNode(
        t,
        async () => {
            await new Promise((resolve) => setTimeout(resolve, 600));
            return { state: "Pending" };
        },
        (attempt) => (attempt === 1 ? {} : observed("Pending")),
    );
    const seen: DeployStatus[] = [];
    const handle = new DeployStatusPoller(context).watch(
        "id",
        { onStatus: ({ status }) => seen.push(status) },
        { initialIntervalMs: 500 },
    );
    await advance(500);
    await advance(100);
    handle.cancel();
    assert.deepEqual(seen, [DeployStatus.INCLUDED_IN_BLOCK]);
});

test("Scala keeps polling only the observer every five seconds", async (t) => {
    const { context, advance, calls } = pollingNode(
        t,
        undefined,
        undefined,
        NodeApiProfile.SCALA,
    );
    const handle = new DeployStatusPoller(context).watch("id");
    await advance(5_000);
    await advance(5_000);
    handle.cancel();
    assert.deepEqual(calls, { validator: [], observer: [0, 5_000, 10_000] });
});

for (const mode of ["offline", "stalled"]) {
    test(`a delayed tick leaves one observer schedule when the validator is ${mode}`, async (t) => {
        const { context, advance, calls } = pollingNode(t, () => {
            if (mode === "stalled") return new Promise(() => {});
            throw new Error("unavailable");
        });
        const handle = new DeployStatusPoller(context).watch(
            "id",
            {},
            {
                initialIntervalMs: 5_000,
                timeoutMs: 2_700_000,
            },
        );

        await advance(5_100);
        for (let tick = 2; tick <= 540; tick++) {
            await advance(4_900);
            await advance(100);
        }
        await assert.rejects(handle.done, DeployTimeoutError);
        assert.equal(calls.observer.length, 102);
        assert.equal(calls.observer[101], 2_695_000);
        if (mode === "offline") {
            assert.deepEqual(calls.observer, calls.validator);
        } else {
            assert.deepEqual(calls.validator, [0]);
            assert.deepEqual(
                calls.observer.slice(0, 4),
                [0, 5_100, 10_100, 15_100],
            );
        }
    });
}

test("joining a slow fallback read preserves the next regular observer tick", async (t) => {
    const { context, calls, advance } = pollingNode(
        t,
        () => {
            if (Date.now() - start === 135_000) throw new Error("offline");
            return { state: "Pending" };
        },
        async () => {
            const elapsed = Date.now() - start;
            if (elapsed === 135_000) {
                await new Promise((resolve) => setTimeout(resolve, 15_100));
            }
            return elapsed >= 160_000 ? observed("Finalized") : {};
        },
    );
    const start = Date.now();
    const handle = new DeployStatusPoller(context).watch("id", {}, adaptive);
    for (let tick = 0; tick < 30; tick++) await advance(5_000);
    await advance(100);
    await advance(14_900);
    assert.deepEqual(calls.observer.slice(-2), [135_000, 165_000]);
    assert.deepEqual(await handle.done, { deployId: "id" });
});

test("an outage just after a regular observer read reuses that tick", async (t) => {
    const { context, calls, advance } = pollingNode(t, (attempt) => {
        if (attempt === 4) throw new Error("offline");
        return { state: "Pending" };
    });
    const handle = new DeployStatusPoller(context).watch("id", {}, adaptive);
    await advance(5_100);
    await advance(5_000);
    await advance(4_900);
    await advance(100);
    await advance(5_000);
    handle.cancel();
    assert.deepEqual(calls.validator, [0, 5_100, 10_100, 15_100, 20_100]);
    assert.deepEqual(calls.observer, [0, 15_000, 20_100]);
});

test("observer cadence resumes from the last fallback read on recovery", async (t) => {
    const { context, advance, calls } = pollingNode(t, (attempt) => {
        if (attempt === 2) throw new Error("unavailable");
        return { state: "Pending" };
    });
    const handle = new DeployStatusPoller(context).watch("id", {}, adaptive);
    await advance(5_100);
    await advance(5_000);
    await advance(4_900);
    await advance(100);
    await advance(5_000);
    await advance(5_000);
    handle.cancel();
    assert.deepEqual(calls.observer, [0, 5_100, 10_100, 25_100]);
});

for (const state of ["Finalized", "Failed"]) {
    test(`an unconfirmed ${state} gets one final check before the default timeout`, async (t) => {
        const { context, advance, calls } = pollingNode(
            t,
            () => ({
                state: Date.now() >= start + 150_000 ? state : "Pending",
            }),
            () => (Date.now() >= start + 155_000 ? observed(state) : {}),
        );
        const start = Date.now();
        const handle = new DeployStatusPoller(context).watch("id", {}, adaptive);
        for (let tick = 0; tick < 36; tick++) await advance(5_000);
        assert.deepEqual(calls.observer.slice(-2), [150_000, 175_000]);
        if (state === "Failed") {
            await assert.rejects(handle.done, DeployVerdictError);
        } else {
            assert.deepEqual(await handle.done, { deployId: "id" });
        }
    });
}

test("an adaptive watch confirms late execution while the validator stays Pending", async (t) => {
    const { context, calls, advance } = pollingNode(t, undefined, () =>
        Date.now() >= start + 155_000 ? observed("Finalized") : {},
    );
    const start = Date.now();
    const handle = new DeployStatusPoller(context).watch("id", {}, adaptive);
    for (let tick = 0; tick < 36; tick++) await advance(5_000);
    assert.deepEqual(await handle.done, { deployId: "id" });
    assert.equal(calls.validator.length, 18);
    assert.equal(calls.observer.length, 8);
    assert.deepEqual(calls.observer.slice(-2), [150_000, 175_000]);
});

test("a stalled final check cannot extend the deadline", async (t) => {
    const { context, calls, advance } = pollingNode(
        t,
        () => ({ state: "Pending" }),
        (attempt) => (attempt === 1 ? {} : new Promise(() => {})),
    );
    const handle = new DeployStatusPoller(context).watch(
        "id",
        {},
        { initialIntervalMs: 70_000, timeoutMs: 30_000 },
    );
    await advance(25_000);
    await advance(5_000);
    await assert.rejects(handle.done, DeployTimeoutError);
    assert.deepEqual(calls.observer, [0, 25_000]);
});

test("a late queue rejection wins before the reservation deadline", async (t) => {
    const { context, advance, calls } = pollingNode(t, () => ({
        state: Date.now() - start >= 2_680_000 ? "Rejected" : "Pending",
    }));
    const start = Date.now();
    const handle = new DeployStatusPoller(context).watch(
        "id",
        {},
        { initialIntervalMs: 5_000, timeoutMs: 2_700_000 },
    );
    for (let tick = 0; tick < 540; tick++) {
        await advance(5_000);
    }
    assert.deepEqual(calls.validator.slice(-2), [2_670_000, 2_695_000]);
    await assert.rejects(handle.done, DeployVerdictError);
});

for (const state of ["Finalized", "Failed"]) {
    test(`a ${state} hint during a slow read queues just one refresh`, async (t) => {
        let release!: () => void;
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        const { context, calls, advance } = pollingNode(
            t,
            (attempt) => ({ state: attempt === 1 ? "Pending" : state }),
            async (attempt) => {
                if (attempt === 1) {
                    await held;
                }
                return {};
            },
        );
        const handle = new DeployStatusPoller(context).watch("id", {}, adaptive);
        await advance(5_000);
        assert.deepEqual(calls.observer, [0]);
        release();
        await advance(5_000);
        assert.deepEqual(calls.observer, [0, 5_000]);
        handle.cancel();
    });
}

test("a short standalone watch joining between ticks gets a fresh read", async (t) => {
    const { context, calls, advance } = pollingNode(t, undefined, (attempt) =>
        attempt === 1 ? {} : observed("Finalized"),
    );
    const poller = new DeployStatusPoller(context);
    const first = poller.watch("id");
    await advance(3_000);
    const second = poller.watch("id", {}, { timeoutMs: 1_000 });
    await advance(1_000);
    assert.deepEqual(await second.done, { deployId: "id" });
    assert.deepEqual(await first.done, { deployId: "id" });
    assert.deepEqual(calls, { validator: [0, 3_000], observer: [0, 3_000] });
});

test("short standalone joins share a refresh and preserve the next fixed tick", async (t) => {
    const { context, calls, advance } = pollingNode(t);
    const poller = new DeployStatusPoller(context);
    const first = poller.watch("id");
    await advance(3_000);
    const second = poller.watch("id", {}, { timeoutMs: 1_000 });
    await advance(100);
    const third = poller.watch("id", {}, { timeoutMs: 1_000 });
    await advance(1_000);
    await assert.rejects(second.done, DeployTimeoutError);
    await assert.rejects(third.done, DeployTimeoutError);
    await advance(900);
    first.cancel();
    assert.deepEqual(calls.validator, [0, 3_000, 5_000]);
    assert.deepEqual(calls.observer, calls.validator);
});

for (const slow of ["observer", "validator"] as const) {
    test(`fixed polling skips a busy ${slow} without queuing a catch-up read`, async (t) => {
        let release!: () => void;
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        const { context, calls, advance } = pollingNode(
            t,
            async () => {
                if (slow === "validator") await held;
                return { state: "Pending" };
            },
            async () => {
                if (slow === "observer") await held;
                return {};
            },
        );
        const handle = new DeployStatusPoller(context).watch("id");
        await advance(5_000);
        await advance(4_900);
        release();
        await advance(100);
        handle.cancel();
        assert.deepEqual(calls[slow], [0, 10_000]);
    });
}

test("Rust watch defaults to fixed five-second reads", async (t) => {
    const { context, calls, advance } = pollingNode(t);
    const handle = new DeployStatusPoller(context).watch("id");
    await advance(5_000);
    await advance(5_000);
    handle.cancel();
    assert.deepEqual(calls.validator, [0, 5_000, 10_000]);
    assert.deepEqual(calls.observer, calls.validator);
});

for (const profile of [NodeApiProfile.RUST, NodeApiProfile.SCALA]) {
    test(`${profile} uses initialIntervalMs once before adapting`, async (t) => {
        const { context, calls, advance } = pollingNode(t, undefined, undefined, profile);
        const handle = new DeployStatusPoller(context).watch(
            "id",
            {},
            { intervalMs: 100, initialIntervalMs: 2_000 },
        );
        await advance(100);
        await advance(1_900);
        await advance(5_000);
        handle.cancel();
        if (profile === NodeApiProfile.RUST) {
            assert.deepEqual(calls.validator, [0, 2_000, 7_000]);
            assert.deepEqual(calls.observer, [0]);
        } else {
            assert.deepEqual(calls.validator, []);
            assert.deepEqual(calls.observer, [0, 2_000, 7_000]);
        }
    });
}

for (const initialIntervalMs of [NaN, Infinity, -1, 0]) {
    test(`invalid initialIntervalMs ${initialIntervalMs} starts no watch`, async (t) => {
        const { context, calls, advance } = pollingNode(t);
        const poller = new DeployStatusPoller(context);

        assert.throws(
            () => poller.watch("id", {}, { initialIntervalMs }),
            RangeError,
        );
        await advance(5_000);
        assert.deepEqual(calls, { observer: [], validator: [] });
    });
}

for (const slow of ["observer", "validator"]) {
    test(`a slow regular ${slow} read cannot consume the final check`, async (t) => {
        const answer = async (source: string) => {
            const elapsed = Date.now() - start;
            if (source === slow && elapsed === 60_000) {
                await new Promise((resolve) => setTimeout(resolve, 4_500));
            }

            const terminal = source === slow && elapsed >= 62_000;
            if (source === "validator") {
                return { state: terminal ? "Rejected" : "Pending" };
            }

            return terminal ? observed("Finalized") : {};
        };
        const { context, calls, advance } = pollingNode(
            t,
            () => answer("validator"),
            () => answer("observer"),
        );
        const start = Date.now();
        const handle = new DeployStatusPoller(context).watch("id", {}, {
            startedAtMs: start - 2_631_000,
            initialIntervalMs: 30_000,
            timeoutMs: 69_000,
        });

        await advance(30_000);
        await advance(30_000);
        await advance(2_000);
        await advance(2_000);
        assert.equal(calls[slow].at(-1), 60_000);
        await advance(500);
        await advance(4_500);
        assert.deepEqual(calls[slow].slice(-2), [60_000, 64_500]);
        if (slow === "validator") {
            await assert.rejects(handle.done, DeployVerdictError);
        } else {
            assert.deepEqual(await handle.done, { deployId: "id" });
        }
    });
}

test("a slow final observer read preserves a fallback tick during an outage", async (t) => {
    const { context, calls, advance } = pollingNode(
        t,
        () => undefined,
        async () => {
            const elapsed = Date.now() - start;
            if (elapsed === 26_000) {
                await new Promise((resolve) => setTimeout(resolve, 4_200));
            }

            return elapsed >= 28_000 ? observed("Finalized") : {};
        },
    );
    const start = Date.now();
    const handle = new DeployStatusPoller(context).watch("id", {}, {
        startedAtMs: start - 2_669_000,
        initialIntervalMs: 30_000,
        timeoutMs: 31_000,
    });

    await advance(26_000);
    await advance(4_000);
    await advance(200);
    await advance(800);
    assert.deepEqual(calls.observer, [0, 26_000, 30_200]);
    assert.deepEqual(await handle.done, { deployId: "id" });
});

test("cancelling one watch discards its queued final reads only", async (t) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
        release = resolve;
    });
    const { context, calls, advance } = pollingNode(
        t,
        async (attempt) => {
            if (attempt === 1) {
                await held;
            }

            return { state: "Pending" };
        },
        async (attempt) => {
            if (attempt === 1) {
                await held;
            }

            return attempt === 3 ? observed("Finalized") : {};
        },
    );
    const poller = new DeployStatusPoller(context);
    const first = poller.watch("first", {}, { ...adaptive, timeoutMs: 7_000 });
    await advance(2_000);
    const second = poller.watch("second", {}, { ...adaptive, timeoutMs: 8_000 });
    first.cancel();
    release();
    await advance(3_000);
    await advance(5_000);

    assert.deepEqual(await second.done, { deployId: "second" });
    assert.deepEqual(calls.observer, [0, 2_000, 5_000]);
    assert.deepEqual(calls.validator, calls.observer);
});

for (const state of ["Failed", "Finalized"]) {
    test(`a delayed ${state} hint preserves inclusion if the refresh stalls`, async (t) => {
        const { context, advance } = pollingNode(
            t,
            async () => {
                await new Promise((resolve) => setTimeout(resolve, 100));
                return { state };
            },
            (attempt) => attempt === 1 ? observed("Pending") : new Promise(() => {}),
        );
        const seen: DeployStatus[] = [];
        const handle = new DeployStatusPoller(context).watch(
            "id",
            { onStatus: ({ status }) => seen.push(status) },
            { ...adaptive, timeoutMs: 12_000 },
        );

        await advance(100);
        await advance(11_900);
        await assert.rejects(handle.done, DeployTimeoutError);
        assert.deepEqual(seen, [DeployStatus.INCLUDED_IN_BLOCK]);
    });
}

test("an abort signal alone does not change the observer status", async (t) => {
    const { context } = pollingNode(t, undefined, () => observed("Finalized"));
    const signal = new AbortController().signal;
    const status = await context.api.getObserverDeployStatus("id");
    assert.deepEqual(await context.api.getObserverDeployStatus("id", signal), status);
    assert.deepEqual(await context.api.getObserverDeployStatus("id", undefined, {
        requireBlockHash: true,
    }), { ...status, blockHash: "b1" });
});

test("standalone pollers share one loop and have independent deadlines without a Client", async (t) => {
    const { context, calls, advance } = pollingNode(t);
    const first = new DeployStatusPoller(context).watch("id", {}, { timeoutMs: 1_000 });
    const second = new DeployStatusPoller(context).watch("id");
    await advance(1_000);
    await assert.rejects(first.done, DeployTimeoutError);
    await advance(4_000);
    second.cancel();
    await advance(5_000);
    assert.deepEqual(calls, { validator: [0, 5_000], observer: [0, 5_000] });
});
