import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { AddressInfo } from "node:net";

import Client, { TTransactionReservationRequest } from "@domains/Client";
import { INetworkConfig } from "@domains/Network";
import { NodeApiProfile } from "@domains/NodeApiProfile";
import { Transaction } from "@domains/Transaction";
import Wallet from "@domains/Wallet";
import Account from "@domains/Account";
import { encodeBase16 } from "@utils/index";
import {
    isLatestBlockRequest,
    readBody,
    sendJson,
} from "../reservation-flow/fakeNode";

interface IPendingDeployRow {
    sig: string;
    deployer: string;
    deployer_address?: string;
    term?: string;
    timestamp: number;
}

interface IFakeHistoryNode {
    config: INetworkConfig;
    pendingQueries: Array<Record<string, unknown>>;
    setPendingRows: (rows: IPendingDeployRow[]) => void;
    close: () => Promise<void>;
}

const NETWORK_NAME: string = "IndexerPendingDeploys";
const PASSWORD: string = "test-wallet-password";
const STORAGE_OPTIONS = { nodeStorageDir: ".tmp/indexer-pending-deploys-flow" };

const BALANCE: bigint = 100000000000n;
const TRANSFER_AMOUNT: bigint = 1n;

const startFakeHistoryNode = async (): Promise<IFakeHistoryNode> => {
    let pendingRows: IPendingDeployRow[] = [];
    const pendingQueries: Array<Record<string, unknown>> = [];

    const handle = async (
        request: http.IncomingMessage,
        response: http.ServerResponse,
    ): Promise<void> => {
        const url: string = request.url ?? "";

        if (url === "/api/status") {
            sendJson(response, {
                shardId: "root",
                minPhloPrice: 1,
                maxPhloLimit: 400000,
            });

            return;
        }

        if (isLatestBlockRequest(url)) {
            sendJson(response, [
                { blockInfo: { blockNumber: "100" } },
            ]);

            return;
        }

        if (url.startsWith("/api/explore-deploy")) {
            await readBody(request);

            sendJson(response, {
                expr: [{ ExprBigInt: { data: BALANCE.toString() } }],
            });

            return;
        }

        if (url.startsWith("/v1/graphql")) {
            const body = JSON.parse(await readBody(request)) as {
                query?: string;
                variables?: Record<string, unknown>;
            };

            if (body.query?.includes("pending_deploys")) {
                pendingQueries.push(body.variables ?? {});

                sendJson(response, {
                    data: { pending_deploys: pendingRows },
                });

                return;
            }

            sendJson(response, {
                data: { transfers: [], deployments: [] },
            });

            return;
        }

        if (url.startsWith("/api/deploy")) {
            response.writeHead(404, { "content-type": "text/plain" });
            response.end("Not found");

            return;
        }

        response.writeHead(404, { "content-type": "text/plain" });
        response.end("Not found");
    };

    const server: http.Server = http.createServer(
        (request: http.IncomingMessage, response: http.ServerResponse) => {
            void handle(request, response).catch(() => {
                if (!response.headersSent) {
                    response.writeHead(500);
                    response.end();
                }
            });
        },
    );

    await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
    });

    const { port } = server.address() as AddressInfo;
    const baseUrl: string = `http://127.0.0.1:${port}`;

    return {
        config: {
            shardId: "root",
            ValidatorURL: baseUrl,
            ReadOnlyURL: baseUrl,
            IndexerURL: `${baseUrl}/v1/graphql`,
            nodeApiProfile: NodeApiProfile.RUST,
            nativeTokenDecimals: 8,
        },
        pendingQueries,
        setPendingRows: (rows: IPendingDeployRow[]) => {
            pendingRows = rows;
        },
        close: () =>
            new Promise<void>((resolve) => {
                server.closeAllConnections();
                server.close(() => resolve());
            }),
    };
};

let node: IFakeHistoryNode;
let client: Client;

const createClient = (): Promise<Client> =>
    Client.create({
        networksConfig: { [NETWORK_NAME]: node.config },
        defaultNetwork: NETWORK_NAME,
        storageOptions: STORAGE_OPTIONS,
        flags: { withInsensitiveCacheStorage: true },
    });

const waitForCachedAccount = async (accountId: string): Promise<void> => {
    for (let attempt: number = 0; attempt < 50; attempt++) {
        const records = await client.getInsensitiveAccountsData();

        if (records.some((record) => record.id === accountId)) {
            return;
        }

        await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }

    assert.fail(`Account ${accountId} was not cached in time`);
};

const toIds = (transactions: Transaction[]): string[] =>
    transactions.map((transaction: Transaction) => transaction.id);

test.before(async () => {
    node = await startFakeHistoryNode();
});

test.beforeEach(async () => {
    client = await createClient();

    await client.clearPersistence();
    await client.close();

    client = await createClient();
});

test.afterEach(async () => {
    await client.close();
});

test.after(async () => {
    await node.close();
});

test("rust pending history merges indexer rows with local reservations and survives wallet close", async () => {
    console.log("\n=== INDEXER PENDING DEPLOYS IN HISTORY ===");

    const wallet: Wallet = await client.createPrivateKeyWallet(
        {
            privateKey: client.generatePrivateKey(),
            accountName: "Pending history wallet",
        },
        PASSWORD,
    );
    const account: Account = wallet.getAccounts()[0];
    const publicKey: string = encodeBase16(account.getPublicKey());
    const localDeployId: string = "local-pending";

    await client.unlockWallet(wallet.getId(), PASSWORD);
    await waitForCachedAccount(account.getId());

    const reservation: TTransactionReservationRequest = {
        walletId: wallet.getId(),
        accountId: account.getId(),
        kind: "transfer",
        deployId: localDeployId,
        to: account.getAddress(),
        amount: TRANSFER_AMOUNT,
        gasCost: 0n,
        pendingAmount: TRANSFER_AMOUNT,
    };

    await client.addTransactionReservation(reservation);

    const now: number = Date.now();

    node.setPendingRows([
        {
            sig: localDeployId,
            deployer: publicKey,
            deployer_address: account.getAddress(),
            term: "Nil",
            timestamp: now - 2000,
        },
        {
            sig: "remote-pending",
            deployer: publicKey,
            deployer_address: account.getAddress(),
            term: "Nil",
            timestamp: now + 1000,
        },
    ]);

    const openHistory: Transaction[] = await client.getTransactionsHistory(
        wallet.getId(),
        account.getId(),
        { sources: ["pending"] },
    );

    console.log("    Open wallet history:", toIds(openHistory));
    console.log("    Pending query variables:", node.pendingQueries[0]);

    assert.deepEqual(toIds(openHistory), ["remote-pending", localDeployId]);

    const localRow: Transaction | undefined = openHistory.find(
        (transaction: Transaction) => transaction.id === localDeployId,
    );

    assert.equal(localRow?.type, "send");
    assert.equal(localRow?.amount, "0.00000001");
    assert.equal(localRow?.detectedBy, "manual");

    assert.equal(node.pendingQueries.length, 1);
    assert.deepEqual(node.pendingQueries[0], {
        address: account.getAddress(),
        publicKey,
        offset: 0,
    });

    const page: Transaction[] = await client.getTransactionsHistory(
        wallet.getId(),
        account.getId(),
        { sources: ["pending"], pagination: { offset: 1, limit: 1 } },
    );

    console.log("    Paginated pending history:", toIds(page));
    console.log("    Paginated query:", node.pendingQueries[1]);

    assert.deepEqual(toIds(page), [localDeployId]);
    assert.deepEqual(node.pendingQueries[1], {
        address: account.getAddress(),
        publicKey,
        offset: 0,
        limit: 2,
    });

    client.closeWallet(wallet.getId());

    const closedHistory: Transaction[] = await client.getTransactionsHistory(
        wallet.getId(),
        account.getId(),
        { sources: ["pending"] },
    );

    console.log("    Closed wallet history:", toIds(closedHistory));

    assert.deepEqual(toIds(closedHistory), ["remote-pending", localDeployId]);
    assert.equal(
        closedHistory.find(
            (transaction: Transaction) => transaction.id === localDeployId,
        )?.type,
        "deploy",
    );
    assert.equal(node.pendingQueries.length, 3);
});
