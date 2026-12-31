import test from "node:test";
import assert from "node:assert/strict";

import PosResultReader from "@services/PosResultReader";

const yes = { ExprBool: { data: true } };
const no = { ExprBool: { data: false } };
const reason = { ExprString: { data: "rejected" } };
const tuple = (...data: unknown[]) => ({ ExprTuple: { data } });

for (const [name, entry] of [
    ["one-element success", tuple(yes)],
    ["success with an empty second element", tuple(yes, {})],
    ["success with a string payload", tuple(yes, { ExprString: { data: "ok" } })],
    ["success with a numeric payload", tuple(yes, { ExprInt: { data: 1 } })],
    ["success with a wide integer payload", tuple(yes, { ExprInt: { data: "9007199254740993" } })],
    ["success with a big integer payload", tuple(yes, { ExprBigInt: { data: "1000000000000000000000" } })],
] as const) {
    test(`pos result reads ${name} only at the requested final block`, () => {
        const accepted = { expr: [entry], block: { blockHash: "final" } };
        assert.deepEqual(PosResultReader.parse(accepted, "final"), { success: true });
        assert.throws(() => PosResultReader.parse({ ...accepted, error: "failed" }, "final"));
        assert.throws(() => PosResultReader.parse(accepted, "fork"));
        assert.throws(() => PosResultReader.parse({ expr: [entry, tuple(no, reason)] }));
        for (const isFinalized of [false, null, "true", 1]) {
            const block = { ...accepted.block, isFinalized };
            assert.throws(() => PosResultReader.parse({ ...accepted, block }, "final"));
        }
    });
}

test("a positive verdict requires a block hash when a block is requested", () => {
    const accepted = { expr: [tuple(yes)] };
    assert.deepEqual(PosResultReader.parse({ ...accepted, block: { blockNumber: 76302 } }), { success: true });
    assert.throws(() => PosResultReader.parse(accepted, "final"));
    assert.throws(() => PosResultReader.parse({ ...accepted, block: {} }, "final"));
});

test("pos result reads a failed verdict with its reason", () => {
    const response: unknown = {
        expr: [
            {
                ExprTuple: {
                    data: [
                        { ExprBool: { data: false } },
                        { ExprString: { data: "Bond is less than minimum!" } },
                    ],
                },
            },
        ],
    };

    assert.deepEqual(PosResultReader.parse(response), {
        success: false,
        reason: "Bond is less than minimum!",
    });
});

test("pos result throws on responses without a verdict", () => {
    assert.throws(() => PosResultReader.parse(undefined), /missing/);
    assert.throws(() => PosResultReader.parse({ expr: [] }), /missing/);
    assert.throws(
        () => PosResultReader.parse({ expr: [{ ExprTuple: { data: [{}] } }] }),
        /no boolean verdict/,
    );
});

test("pos result preserves a negative verdict without a reason", () => {
    assert.deepEqual(PosResultReader.parse({
        expr: [{ ExprTuple: { data: [{ ExprBool: { data: false } }] } }],
    }), { success: false });
});

test("pos result refuses malformed and conflicting channel entries", () => {
    for (const expr of [
        [tuple(yes, no)],
        [tuple(yes, tuple(no, reason))],
        [tuple(yes, {}, reason)],
        [tuple(yes, { ...no, ...reason })],
        [tuple(yes, { ExprString: { data: 42 } })],
        [tuple(yes, { ExprInt: {} })],
        [tuple(yes, { ExprInt: { data: null } })],
        [tuple(yes, { ExprInt: { data: 1.5 } })],
        [tuple(yes, { ExprInt: { data: false } })],
        [tuple(yes, { ExprBigInt: { data: "1e2" } })],
        [tuple(yes, { ExprBigInt: { data: {} } })],
        [tuple(yes, { ExprUnexpected: { data: 42 } })],
        [tuple(yes, { error: "failed" })],
        [tuple(yes, 123)],
        [tuple(yes, null)],
        [tuple(yes, [])],
        [tuple(no, {})],
        [tuple(no, 123)],
        [tuple(no, reason, yes)],
        [tuple({ ...yes, ...reason })],
        [tuple({ ExprBool: { data: "true" } })],
    ]) {
        assert.throws(() => PosResultReader.parse({ expr }));
    }
});
