import test from "node:test";
import assert from "node:assert/strict";

import { parsePosResult } from "@domains/Deploy/posResult";

const BOND_SUCCESS_RESPONSE: unknown = {
    expr: [{ ExprTuple: { data: [{ ExprBool: { data: true } }] } }],
    block: { blockNumber: 76302 },
};

test("pos result reads a successful bond verdict", () => {
    assert.deepEqual(parsePosResult(BOND_SUCCESS_RESPONSE), {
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
