import test from "node:test";
import assert from "node:assert/strict";

import ApiClientManager, { IApiClients } from "@domains/ApiClientManager";
import { NetworkId } from "@domains/Network";
import { NodeApiProfile } from "@domains/NodeApiProfile";
import { Transaction } from "@domains/Transaction";
import { createNodeApiAdapter } from "@fabrics/nodeApiAdapter";
import AccountDataService from "@services/AccountDataService";
import {
    GraphqlParser,
    PendingDeploysQueryData,
} from "@services/GraphqlParser";
import TransactionsHistoryAggregator from "@services/TransactionsHistoryAggregator";

const NETWORK_ID: NetworkId = "test-network";
const OTHER_NETWORK_ID: NetworkId = "other-network";

const ADDRESS: string = "1111pendingaddress";
const PUBLIC_KEY: string = "02pendingpublickey";

const makePendingTransaction = (
    id: string,
    time: string,
    networkId: NetworkId = NETWORK_ID,
    overrides: Partial<Transaction> = {},
): Transaction => ({
    id,
    timestamp: new Date(`2026-12-04T${time}:00.000Z`),
    type: "deploy",
    status: "pending",
    from: PUBLIC_KEY,
    deployId: id,
    networkId,
    ...overrides,
});

const createIndexerClients = (
    response: PendingDeploysQueryData,
    calls: Array<{ address: string; publicKey: string }>,
): IApiClients =>
    ({
        indexer: {
            getPendingDeploys: async (
                address: string,
                publicKey: string,
            ): Promise<PendingDeploysQueryData> => {
                calls.push({ address, publicKey });

                return response;
            },
        },
    }) as unknown as IApiClients;

test("the pending deploys request uses the documented filters and pagination", () => {
    console.log("\n=== PENDING DEPLOYS REQUEST SHAPE ===");

    const { query, variables } = GraphqlParser.createPendingDeploysRequest(
        ` ${ADDRESS} `,
        ` ${PUBLIC_KEY} `,
        { offset: 2, limit: 5 },
    );

    console.log("    Variables:", JSON.stringify(variables));

    assert.match(query, /pending_deploys\(/);
    assert.match(query, /deployer: \{ _eq: \$publicKey \}/);
    assert.match(query, /deployer_address: \{ _eq: \$address \}/);
    assert.match(query, /order_by: \{ timestamp: desc \}/);
    assert.match(query, /offset: \$offset/);
    assert.match(query, /limit: \$limit/);
    assert.match(query, /\bsig\b/);
    assert.deepEqual(variables, {
        address: ADDRESS,
        publicKey: PUBLIC_KEY,
        offset: 2,
        limit: 5,
    });
});

test("the pending deploys request omits an unspecified limit", () => {
    console.log("\n=== PENDING DEPLOYS REQUEST WITHOUT LIMIT ===");

    const { variables } = GraphqlParser.createPendingDeploysRequest(
        ADDRESS,
        PUBLIC_KEY,
    );

    console.log("    Variables:", JSON.stringify(variables));

    assert.deepEqual(variables, {
        address: ADDRESS,
        publicKey: PUBLIC_KEY,
        offset: 0,
    });
});

test("pending deploy rows map to pending deploy transactions", () => {
    console.log("\n=== PENDING DEPLOY MAPPING ===");

    const transactions: Transaction[] = GraphqlParser.mapPendingDeploys(
        {
            pending_deploys: [
                {
                    sig: "older",
                    deployer: ` ${PUBLIC_KEY} `,
                    deployer_address: ADDRESS,
                    term: "Nil",
                    timestamp: "2026-12-04T12:00:00.000Z",
                },
                {
                    sig: "newer",
                    deployer: PUBLIC_KEY,
                    term: "newer-term",
                    timestamp: Date.parse("2026-12-04T13:00:00.000Z"),
                },
            ],
        },
        NETWORK_ID,
    );

    console.log("    Mapped ids:", transactions.map((row) => row.id));

    assert.deepEqual(
        transactions.map((row: Transaction) => row.id),
        ["newer", "older"],
    );

    const older: Transaction = transactions[1];

    assert.equal(older.type, "deploy");
    assert.equal(older.status, "pending");
    assert.equal(older.from, PUBLIC_KEY);
    assert.equal(older.deployId, "older");
    assert.equal(older.contractCode, "Nil");
    assert.equal(older.detectedBy, "auto");
    assert.equal(older.networkId, NETWORK_ID);
});

test("pending deploy mapping drops malformed rows and duplicates by signature", () => {
    console.log("\n=== PENDING DEPLOY MAPPING GUARDS ===");

    const transactions: Transaction[] = GraphqlParser.mapPendingDeploys(
        {
            pending_deploys: [
                {
                    sig: "duplicate",
                    deployer: PUBLIC_KEY,
                    timestamp: "2026-12-04T12:00:00.000Z",
                },
                {
                    sig: "duplicate",
                    deployer: PUBLIC_KEY,
                    timestamp: "2026-12-04T12:05:00.000Z",
                },
                { sig: "", deployer: PUBLIC_KEY },
                { sig: "missing-deployer", deployer: "   " },
            ],
        },
        NETWORK_ID,
    );

    console.log("    Mapped rows:", transactions.length);

    assert.equal(transactions.length, 1);
    assert.equal(transactions[0].id, "duplicate");
    assert.equal(
        transactions[0].timestamp.getTime(),
        new Date("2026-12-04T12:05:00.000Z").getTime(),
    );
});

test("pending deploy mapping returns an empty list for a missing payload", () => {
    assert.deepEqual(GraphqlParser.mapPendingDeploys(undefined, NETWORK_ID), []);
});

test("only the rust profile reads pending deploys from the indexer", async () => {
    console.log("\n=== PENDING DEPLOYS PROFILE GATING ===");

    const calls: Array<{ address: string; publicKey: string }> = [];
    const response: PendingDeploysQueryData = {
        pending_deploys: [{ sig: "pending", deployer: PUBLIC_KEY }],
    };

    const rust = createNodeApiAdapter(
        NodeApiProfile.RUST,
        createIndexerClients(response, calls),
    );
    const scala = createNodeApiAdapter(
        NodeApiProfile.SCALA,
        createIndexerClients(response, calls),
    );

    const rustResult = await rust.getPendingDeploys(ADDRESS, PUBLIC_KEY);
    const scalaResult = await scala.getPendingDeploys(ADDRESS, PUBLIC_KEY);

    console.log("    Indexer calls:", calls.length);
    console.log("    Rust result rows:", rustResult?.pending_deploys?.length);
    console.log("    Scala result:", scalaResult);

    assert.deepEqual(calls, [{ address: ADDRESS, publicKey: PUBLIC_KEY }]);
    assert.equal(rustResult, response);
    assert.equal(scalaResult, undefined);
});

test("pending sources merge by deploy id with the local reservation winning", () => {
    console.log("\n=== PENDING SOURCE DEDUPLICATION ===");

    const local: Transaction[] = [
        makePendingTransaction("shared", "12:00", NETWORK_ID, {
            type: "send",
            status: "pending",
            amount: "1.5",
            detectedBy: "manual",
        }),
        makePendingTransaction("foreign-local", "11:00", OTHER_NETWORK_ID),
    ];

    const indexed: Transaction[] = [
        makePendingTransaction("remote", "12:10"),
        makePendingTransaction("shared", "12:05"),
        makePendingTransaction("foreign-indexed", "11:30", OTHER_NETWORK_ID),
    ];

    const merged: Transaction[] =
        TransactionsHistoryAggregator.mergePendingTransactions(
            local,
            indexed,
            NETWORK_ID,
        );

    console.log("    Merged ids:", merged.map((row) => row.id));

    assert.deepEqual(
        merged.map((row: Transaction) => row.id),
        ["remote", "shared"],
    );
    assert.equal(merged[1].type, "send");
    assert.equal(merged[1].amount, "1.5");
    assert.equal(merged[1].detectedBy, "manual");
});

test("merged pending rows paginate after deduplication", () => {
    console.log("\n=== PENDING SOURCE PAGINATION ===");

    const merged: Transaction[] =
        TransactionsHistoryAggregator.mergePendingTransactions(
            [makePendingTransaction("p1", "12:00")],
            [
                makePendingTransaction("p1", "12:00"),
                makePendingTransaction("p2", "11:00"),
                makePendingTransaction("p3", "10:00"),
            ],
            NETWORK_ID,
        );

    const page: Transaction[] =
        TransactionsHistoryAggregator.paginatePendingTransactions(
            merged,
            NETWORK_ID,
            { offset: 1, limit: 1 },
        );

    assert.deepEqual(
        page.map((row: Transaction) => row.id),
        ["p2"],
    );
});

test("account data service maps pending rows to an explicit network", async () => {
    console.log("\n=== ACCOUNT DATA SERVICE PENDING READ ===");

    const calls: Array<{
        address: string;
        publicKey: string;
        networkId?: NetworkId;
    }> = [];
    const api = {
        getPendingDeploys: async (
            address: string,
            publicKey: string,
        ): Promise<PendingDeploysQueryData> => {
            calls.push({ address, publicKey, networkId: OTHER_NETWORK_ID });

            return {
                pending_deploys: [
                    {
                        sig: "remote",
                        deployer: PUBLIC_KEY,
                        timestamp: Date.parse("2026-12-04T13:00:00.000Z"),
                    },
                ],
            };
        },
    };
    const provider = {
        getApi: () => api,
    };
    const manager = {
        getCurrentNetworkId: () => NETWORK_ID,
        createNetworkContext: (networkId: NetworkId) => ({
            networkId,
            api,
        }),
    };
    const service = new AccountDataService(
        provider as never,
        manager as unknown as ApiClientManager,
    );

    const transactions: Transaction[] =
        await service.getPendingDeployTransactions(
            ADDRESS,
            PUBLIC_KEY,
            {},
            OTHER_NETWORK_ID,
        );

    console.log("    Rows:", transactions.map((row) => row.id));

    assert.deepEqual(calls, [
        {
            address: ADDRESS,
            publicKey: PUBLIC_KEY,
            networkId: OTHER_NETWORK_ID,
        },
    ]);
    assert.equal(transactions.length, 1);
    assert.equal(transactions[0].id, "remote");
    assert.equal(transactions[0].networkId, OTHER_NETWORK_ID);
});

test("account data service returns no pending rows for the scala profile", async () => {
    console.log("\n=== ACCOUNT DATA SERVICE SCALA GATING ===");

    const calls: Array<{ address: string; publicKey: string }> = [];
    const scala = createNodeApiAdapter(
        NodeApiProfile.SCALA,
        createIndexerClients({ pending_deploys: [] }, calls),
    );
    const provider = {
        getApi: () => scala,
    };
    const manager = {
        getCurrentNetworkId: () => NETWORK_ID,
    };
    const service = new AccountDataService(
        provider as never,
        manager as unknown as ApiClientManager,
    );

    const transactions: Transaction[] =
        await service.getPendingDeployTransactions(ADDRESS, PUBLIC_KEY);

    assert.deepEqual(transactions, []);
    assert.equal(calls.length, 0);
});
