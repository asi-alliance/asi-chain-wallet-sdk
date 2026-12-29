import test from "node:test";
import assert from "node:assert/strict";

import { parsePosResult } from "@services/ValidatorOperation/posResult";

const BOND_SUCCESS_RESPONSE: unknown = {
    expr: [{ ExprTuple: { data: [{ ExprBool: { data: true } }] } }],
    block: { blockNumber: 76302 },
};

test("pos result reads a successful bond verdict", () => {
    assert.deepEqual(parsePosResult(BOND_SUCCESS_RESPONSE), {
        success: true,
    });
});

test("a positive verdict cannot override a conflicting block hash or node error", () => {
    const accepted = { expr: [{ ExprTuple: { data: [{ ExprBool: { data: true } }] } }] };
    assert.throws(() => parsePosResult({ ...accepted, error: "failed" }));
    assert.throws(() => parsePosResult(accepted, "final"));
    assert.throws(() => parsePosResult({ ...accepted, block: {} }, "final"));
    for (const isFinalized of [false, null, "true", 1]) {
        assert.throws(() => parsePosResult({ ...accepted, block: { blockHash: "final", isFinalized } }, "final"));
    }
    assert.throws(() => parsePosResult({ ...accepted, block: { blockHash: "fork" } }, "final"));
    assert.deepEqual(parsePosResult({ ...accepted, block: { blockHash: "final" } }, "final"), {
        success: true,
    });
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

    assert.deepEqual(parsePosResult(response), {
        success: false,
        reason: "Bond is less than minimum!",
    });
});

test("pos result throws on responses without a verdict", () => {
    assert.throws(() => parsePosResult(undefined), /missing/);
    assert.throws(() => parsePosResult({ expr: [] }), /missing/);
    assert.throws(
        () => parsePosResult({ expr: [{ ExprTuple: { data: [{}] } }] }),
        /no boolean verdict/,
    );
});

test("pos result preserves a negative verdict without a reason", () => {
    assert.deepEqual(parsePosResult({
        expr: [{ ExprTuple: { data: [{ ExprBool: { data: false } }] } }],
    }), { success: false });
});

test("pos result refuses malformed and conflicting channel entries", () => {
    const yes = { ExprBool: { data: true } };
    const no = { ExprBool: { data: false } };
    const reason = { ExprString: { data: "rejected" } };
    const tuple = (...data: unknown[]) => ({ ExprTuple: { data } });

    for (const expr of [
        [tuple(yes), tuple(no, reason)],
        [tuple(yes, no)],
        [tuple(yes, reason)],
        [tuple(no, 123)],
        [tuple(no, reason, yes)],
        [tuple({ ...yes, ...reason })],
        [tuple({ ExprBool: { data: "true" } })],
    ]) {
        assert.throws(() => parsePosResult({ expr }));
    }
});
