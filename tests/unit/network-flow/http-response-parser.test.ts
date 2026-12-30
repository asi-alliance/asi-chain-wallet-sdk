import assert from "node:assert/strict";
import test from "node:test";
import type { AxiosAdapter } from "axios";

import type { TAxiosClientConfig } from "@domains/BaseHttpClient";
import { DeployStatus, IDeployStatusResult } from "@domains/Deploy";
import IndexerClient from "@domains/IndexerClient";
import NodeApiAdapter, { DeployFinalizationState } from "@domains/NodeApiAdapter";
import ObserverClient from "@domains/ObserverClient";
import ValidatorClient from "@domains/ValidatorClient";
import HttpResponseParser from "@services/HttpResponseParser";

const UNTERMINATED_QUOTES_COUNT = 100_000;
const ESCAPED_QUOTES_COUNT = 3_500_000;
const LINEAR_PARSE_BUDGET_MS = 1000;

const MAX_SAFE_INTEGER = BigInt(Number.MAX_SAFE_INTEGER);
const FIRST_UNSAFE_INTEGER = String(MAX_SAFE_INTEGER + 1n);
const UNSAFE_INTEGER = String(MAX_SAFE_INTEGER + 2n);
const NEGATIVE_UNSAFE_INTEGER = `-${UNSAFE_INTEGER}`;
const NODE_BALANCE = "49985999997359719";
const TWENTY_DIGIT_INTEGER = "12345678901234567890";
const MAX_UINT64 = "18446744073709551615";

const parse = (data: unknown): unknown =>
    HttpResponseParser.parseWithBigIntegersAsStrings(data);

test("unsafe integers from a node response are returned as strings", () => {
    const response = parse(
        `{"expr":[{"ExprInt":{"data":${NODE_BALANCE}}}],"debt":${NEGATIVE_UNSAFE_INTEGER},"edge":${FIRST_UNSAFE_INTEGER}}`,
    );

    assert.deepEqual(response, {
        expr: [{ ExprInt: { data: NODE_BALANCE } }],
        debt: NEGATIVE_UNSAFE_INTEGER,
        edge: FIRST_UNSAFE_INTEGER,
    });
});

test("a bare unsafe integer and unsafe integers in nested arrays are returned as strings", () => {
    assert.equal(parse(TWENTY_DIGIT_INTEGER), TWENTY_DIGIT_INTEGER);

    assert.deepEqual(
        parse(
            `[[${UNSAFE_INTEGER},${NEGATIVE_UNSAFE_INTEGER}],[1,[${MAX_UINT64}]]]`,
        ),
        [
            [UNSAFE_INTEGER, NEGATIVE_UNSAFE_INTEGER],
            [1, [MAX_UINT64]],
        ],
    );
});

test("safe integers and non-integer numbers stay numbers", () => {
    const response = parse(
        `{"seqNum":18397,"max":${Number.MAX_SAFE_INTEGER},"faultTolerance":0.9999934,"finalFaultTolerance":1.0,"huge":1.5e300}`,
    );

    assert.deepEqual(response, {
        seqNum: 18397,
        max: Number.MAX_SAFE_INTEGER,
        faultTolerance: 0.9999934,
        finalFaultTolerance: 1.0,
        huge: 1.5e300,
    });
});

test("non-canonical integer tokens in expression data are returned as strings", () => {
    const response: unknown = HttpResponseParser.parseExploratoryDeployResponse(
        `{"expr":[{"ExprInt":{"data":1.0}},{"ExprBigInt":{"data":1.00000000000000001}},{"ExprInt":{"data":1e2}}]}`,
    );

    assert.deepEqual(response, {
        expr: [
            { ExprInt: { data: "1.0" } },
            { ExprBigInt: { data: "1.00000000000000001" } },
            { ExprInt: { data: "1e2" } },
        ],
    });
});

test("float expression data keeps its number type", () => {
    const response: unknown = HttpResponseParser.parseExploratoryDeployResponse(
        `{"expr":[{"ExprFloat":{"data":1.0}},{"ExprFloat":{"data":0.9999934}}]}`,
    );

    assert.deepEqual(response, {
        expr: [
            { ExprFloat: { data: 1.0 } },
            { ExprFloat: { data: 0.9999934 } },
        ],
    });
});

test("expression data lookup works after another property", () => {
    const response: unknown = HttpResponseParser.parseExploratoryDeployResponse(
        `{"expr":[{"ExprBigInt":{"previous":0,"data":1e2}},{"ExprFloat":{"previous":0,"data":1.0}}]}`,
    );

    assert.deepEqual(response, {
        expr: [
            { ExprBigInt: { previous: 0, data: "1e2" } },
            { ExprFloat: { previous: 0, data: 1.0 } },
        ],
    });
});

test("expression data lookup handles whitespace and escaped keys", () => {
    const response: unknown = HttpResponseParser.parseExploratoryDeployResponse(
        `{
            "e\\u0078pr" : [
                { "Expr\\u0049nt" : { "data" : 1.0 } },
                { "ExprBigInt" : { "da\\u0074a" : 1e2 } }
            ],
            "other" : 1.0
        }`,
    );

    assert.deepEqual(response, {
        expr: [
            { ExprInt: { data: "1.0" } },
            { ExprBigInt: { data: "1e2" } },
        ],
        other: 1,
    });
});

test("exploratory parsing only treats direct entries of the expr array as integer expressions", () => {
    const response: unknown = HttpResponseParser.parseExploratoryDeployResponse(
        `{
            "expr": [
                { "ExprInt": { "data": 1e2 }, "nested": { "ExprInt": { "data": 1.0 } } },
                [{ "ExprInt": { "data": 1e2 } }]
            ],
            "ExprBigInt": { "data": 1e2 }
        }`,
    );

    assert.deepEqual(response, {
        expr: [
            { ExprInt: { data: "1e2" }, nested: { ExprInt: { data: 1 } } },
            [{ ExprInt: { data: 100 } }],
        ],
        ExprBigInt: { data: 100 },
    });
});

test("exploratory parsing returns malformed JSON before replacing numbers", () => {
    const rawResponse: string = `{
        "expr": [{ "ExprInt": { "data": ${NODE_BALANCE} } }, { "ExprInt": { "data": 01.0 } }]
    }`;

    const response: unknown = HttpResponseParser.parseExploratoryDeployResponse(
        rawResponse,
    );

    assert.equal(response, rawResponse);
});

test("only exploratory deploy requests opt into expression number parsing", async () => {
    const rawExpressions: string = `[
        { "ExprInt": { "data": 1e2 } },
        { "ExprBigInt": { "data": ${NODE_BALANCE} } }
    ]`;
    const rawResponse: string = `{
        "expr": ${rawExpressions},
        "blockHash": "example-block",
        "finalizationState": "Finalized"
    }`;
    const rawGraphqlResponse: string = `{
        "data": { "expr": ${rawExpressions}, "transfers": [{ "amount_asi": 1.5 }] }
    }`;
    const adapter: AxiosAdapter = async (config) => ({
        config,
        data: config.url === "" ? rawGraphqlResponse : rawResponse,
        status: 200,
        statusText: "OK",
        headers: {},
    });
    const config: TAxiosClientConfig = {
        baseUrl: "http://node.test",
        axiosConfig: { adapter },
    };
    const observer: ObserverClient = new ObserverClient(config);
    const validator: ValidatorClient = new ValidatorClient(config);
    const indexer: IndexerClient = new IndexerClient(config);
    const api: NodeApiAdapter = new NodeApiAdapter({
        observer,
        validator,
        indexer,
    });
    const numericExpressions = [
        { ExprInt: { data: 100 } },
        { ExprBigInt: { data: NODE_BALANCE } },
    ];

    const observerExplore: unknown = await api.exploreDeploy("Nil");
    const validatorExplore: unknown = await validator.submitExploratoryDeploy({
        term: "Nil",
    });
    const nodeResponse: unknown = await observer.getDeploy("example-deploy");
    const deployStatus: IDeployStatusResult = await api.getDeployStatus(
        "example-deploy",
    );
    const graphqlResponse: unknown = await indexer.getTransactionHistory(
        "address",
        "public-key",
    );

    assert.deepEqual(observerExplore, {
        expr: [
            { ExprInt: { data: "1e2" } },
            { ExprBigInt: { data: NODE_BALANCE } },
        ],
        blockHash: "example-block",
        finalizationState: DeployFinalizationState.FINALIZED,
    });
    assert.deepEqual(validatorExplore, observerExplore);
    assert.deepEqual(nodeResponse, {
        expr: numericExpressions,
        blockHash: "example-block",
        finalizationState: DeployFinalizationState.FINALIZED,
    });
    assert.equal(deployStatus.status, DeployStatus.FINALIZED);
    assert.deepEqual(graphqlResponse, {
        expr: numericExpressions,
        transfers: [{ amount_asi: 1.5 }],
    });
});

test("digits inside strings are left untouched, including after escaped quotes", () => {
    const response = parse(
        `{"blockSize":"103284","note":"x\\"${UNSAFE_INTEGER}","path":"C:\\\\${TWENTY_DIGIT_INTEGER}"}`,
    );

    assert.deepEqual(response, {
        blockSize: "103284",
        note: `x"${UNSAFE_INTEGER}`,
        path: `C:\\${TWENTY_DIGIT_INTEGER}`,
    });
});

test("parsing a crafted response of unterminated quotes takes linear time", () => {
    const crafted = '"' + '\\"'.repeat(UNTERMINATED_QUOTES_COUNT);

    const startedAt = performance.now();
    const response = parse(crafted);
    const elapsedMs = performance.now() - startedAt;

    assert.equal(response, crafted);
    assert.ok(
        elapsedMs < LINEAR_PARSE_BUDGET_MS,
        `parsing took ${elapsedMs.toFixed(1)}ms`,
    );
});

test("a valid response with millions of escaped quotes is parsed into an object", () => {
    const expr = '"'.repeat(ESCAPED_QUOTES_COUNT);

    const response = parse(JSON.stringify({ expr }));

    assert.deepEqual(response, { expr });
});

test("invalid json and non-string data are returned as they are", () => {
    const payload = { already: "parsed" };

    assert.equal(parse("not json {"), "not json {");
    assert.equal(parse(payload), payload);
    assert.equal(parse(undefined), undefined);
});
