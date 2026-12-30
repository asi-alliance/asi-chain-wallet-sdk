import test from "node:test";
import assert from "node:assert/strict";

import ApiClientManager, { IApiClients } from "@domains/ApiClientManager";
import NodeApiProvider from "@domains/NodeApiProvider";
import NodeApiAdapter, { DeployFinalizationState } from "@domains/NodeApiAdapter";
import { NodeApiProfile } from "@domains/NodeApiProfile";
import { INetworkContext } from "@domains/Network";
import { DeployStatus, IDeployStatusResult } from "@domains/Deploy";
import { IGetBlocksParams } from "@domains/ObserverClient";
import DeployStatusPoller from "@services/DeployStatusPoller";
import ReservationAdapter from "@domains/ReservationAdapter";
import { DEFAULT_PHLO_LIMIT, DEFAULT_PHLO_PRICE } from "@config/index";
import { MAX_UINT256 } from "@utils/constants";
import { NETWORKS_CONFIG, RUST_NETWORK, SCALA_NETWORK } from "./networks";

interface IExploreCall {
    client: string;
    body: unknown;
}

interface IDeployResponse {
    blockHash: string;
    deployId?: string;
    blockNumber?: number;
    isFinalized?: boolean;
    finalizationState?: DeployFinalizationState;
    faultTolerance?: number;
}

interface IRustBlockNumberCase {
    blockNumber: unknown;
    expected: number;
}

const LATEST_BLOCK_NUMBER: number = 42;

const WIDE_PHLO_PRICE: bigint = 9007199254740993n;
const MAX_PHLO_CHARGE: bigint = 3n * WIDE_PHLO_PRICE;

const INVALID_BLOCK_NUMBER_ERROR: RegExp =
    /Block number must be a non-negative safe integer/;

const INVALID_TRANSFER_PHLO_PRICE_ERROR: RegExp =
    /ReservationAdapter\.getTransferGasReserve: Phlo price must be a positive integer not greater than/;

const DEPLOY_ID: string = "3044022012ab";
const BLOCK_HASH: string = "bcd950e8b296";
const DEPLOY_BLOCK_NUMBER: number = 524;

const FULL_FAULT_TOLERANCE: number = 1;

const INVALID_BLOCK_RESPONSES: unknown[][] = [
    [],
    [null],
    [{ blockInfo: null }],
];

const RUST_PENDING_DEPLOY: IDeployResponse = {
    deployId: DEPLOY_ID,
    blockHash: BLOCK_HASH,
    blockNumber: DEPLOY_BLOCK_NUMBER,
    isFinalized: false,
    finalizationState: DeployFinalizationState.PENDING,
};

const RUST_FINALIZED_DEPLOY: IDeployResponse = {
    ...RUST_PENDING_DEPLOY,
    isFinalized: true,
    finalizationState: DeployFinalizationState.FINALIZED,
};

const RUST_FINALIZED_BLOCK_DEPLOY: IDeployResponse = {
    ...RUST_PENDING_DEPLOY,
    isFinalized: true,
};

const RUST_FAILED_DEPLOY: IDeployResponse = {
    ...RUST_PENDING_DEPLOY,
    isFinalized: true,
    finalizationState: DeployFinalizationState.FAILED,
};

const createBlocksClients = (
    blocks: unknown[],
    calls: (IGetBlocksParams | undefined)[],
): IApiClients =>
    ({
        observer: {
            getBlocks: async (params?: IGetBlocksParams) => {
                calls.push(params);

                return blocks;
            },
        },
    }) as unknown as IApiClients;

const createDeployClients = (deploy: IDeployResponse): IApiClients =>
    ({
        validator: {
            getDeployFinalizationStatus: async () => ({ state: DeployFinalizationState.PENDING }),
        },
        observer: {
            getDeploy: async () => deploy,
        },
    }) as unknown as IApiClients;

const readDeployStatus = async (
    deploy: IDeployResponse,
): Promise<DeployStatus> => {
    const api = new NodeApiAdapter(createDeployClients(deploy));
    const result: IDeployStatusResult = await api.getDeployStatus(DEPLOY_ID);

    return result.status;
};

const readRustLatestBlockNumber = (blocks: unknown[]): Promise<number> =>
    new NodeApiAdapter(
        createBlocksClients(blocks, []),
    ).getLatestBlockNumber();

const createStubClients = (calls: IExploreCall[]): IApiClients => {
    const createStub = (name: string) => ({
        submitExploratoryDeploy: async (body: unknown) => {
            calls.push({ client: name, body });

            return { expr: [] };
        },
    });

    return {
        validator: createStub("validator"),
        observer: createStub("observer"),
        indexer: createStub("indexer"),
    } as unknown as IApiClients;
};

const initApiClientManager = (defaultNetwork: string): ApiClientManager => {
    const apiClientManager: ApiClientManager = ApiClientManager.getInstance();

    apiClientManager.close();
    apiClientManager.initialize(NETWORKS_CONFIG, [], defaultNetwork);

    return apiClientManager;
};

console.log("\n[TEST NETWORKS]");
console.log("    Scala network:", SCALA_NETWORK);
console.log("    Rust network:", RUST_NETWORK);

test("the node API sends exploratory deploy to the observer as a json term", async () => {
    console.log("\n=== RUST EXPLORATORY DEPLOY SHAPE ===");

    const calls: IExploreCall[] = [];

    const adapter: NodeApiAdapter = new NodeApiAdapter(
        createStubClients(calls),
    );

    await adapter.exploreDeploy("Nil");

    console.log("    Calls:", JSON.stringify(calls));

    assert.equal(calls.length, 1);
    assert.equal(calls[0].client, "observer");
    assert.deepEqual(calls[0].body, { term: "Nil" });
});

test("the node API prices phlo as uint256 and reserves the maximum transfer charge", () => {
    console.log("\n=== RUST PHLO PRICING ===");

    const adapter: NodeApiAdapter = new NodeApiAdapter(
        createStubClients([]),
    );

    console.log("    Max phlo price:", adapter.getMaxPhloPrice().toString());
    console.log(
        "    Transfer gas reserve:",
        adapter.getTransferGasReserve(MAX_PHLO_CHARGE).toString(),
    );

    assert.equal(adapter.getMaxPhloPrice(), MAX_UINT256);
    assert.equal(
        adapter.toDeployPhloPrice(WIDE_PHLO_PRICE),
        WIDE_PHLO_PRICE.toString(),
    );
    assert.equal(
        adapter.getTransferGasReserve(MAX_PHLO_CHARGE),
        MAX_PHLO_CHARGE,
    );
});

test("the node API reads the latest block number from the summary block envelope", async () => {
    console.log("\n=== RUST LATEST BLOCK NUMBER ===");

    const calls: (IGetBlocksParams | undefined)[] = [];

    const adapter: NodeApiAdapter = new NodeApiAdapter(
        createBlocksClients(
            [{ blockInfo: { blockNumber: String(LATEST_BLOCK_NUMBER) } }],
            calls,
        ),
    );

    const blockNumber: number = await adapter.getLatestBlockNumber();

    console.log("    Blocks request params:", JSON.stringify(calls[0]));
    console.log("    Latest block number:", blockNumber);

    assert.equal(blockNumber, LATEST_BLOCK_NUMBER);
    assert.deepEqual(calls, [{ depth: 1, view: "summary" }]);
});

test("the node API does not read the flat block number", async () => {
    console.log("\n=== RUST FLAT BLOCK NUMBER ===");

    await assert.rejects(
        readRustLatestBlockNumber([
            { blockInfo: "", blockNumber: LATEST_BLOCK_NUMBER },
        ]),
        INVALID_BLOCK_NUMBER_ERROR,
    );

    console.log("    Flat block number rejected");
});

test("the node API accepts safe non-negative block numbers as numbers and strings", async () => {
    console.log("\n=== RUST VALID BLOCK NUMBERS ===");

    const cases: IRustBlockNumberCase[] = [
        { blockNumber: LATEST_BLOCK_NUMBER, expected: LATEST_BLOCK_NUMBER },
        {
            blockNumber: String(LATEST_BLOCK_NUMBER),
            expected: LATEST_BLOCK_NUMBER,
        },
        { blockNumber: 0, expected: 0 },
        { blockNumber: "0", expected: 0 },
        {
            blockNumber: Number.MAX_SAFE_INTEGER,
            expected: Number.MAX_SAFE_INTEGER,
        },
        {
            blockNumber: String(Number.MAX_SAFE_INTEGER),
            expected: Number.MAX_SAFE_INTEGER,
        },
    ];

    for (const { blockNumber, expected } of cases) {
        const latestBlockNumber: number = await readRustLatestBlockNumber([
            { blockInfo: { blockNumber } },
        ]);

        console.log("    Accepted:", JSON.stringify(blockNumber));

        assert.equal(latestBlockNumber, expected);
    }
});

test("the node API rejects block numbers that are not safe non-negative integers", async () => {
    console.log("\n=== RUST INVALID BLOCK NUMBERS ===");

    const invalidBlockNumbers: unknown[] = [
        undefined,
        null,
        true,
        -1,
        1.5,
        Number.MAX_SAFE_INTEGER + 1,
        "",
        "-1",
        "1.5",
        "1e3",
        "00",
        "0123",
        String(Number.MAX_SAFE_INTEGER + 1),
    ];

    for (const blockNumber of invalidBlockNumbers) {
        console.log("    Rejecting:", JSON.stringify(blockNumber));

        await assert.rejects(
            readRustLatestBlockNumber([{ blockInfo: { blockNumber } }]),
            INVALID_BLOCK_NUMBER_ERROR,
        );
    }

    for (const blocks of INVALID_BLOCK_RESPONSES) {
        console.log("    Rejecting response:", JSON.stringify(blocks));

        await assert.rejects(
            readRustLatestBlockNumber(blocks),
            INVALID_BLOCK_NUMBER_ERROR,
        );
    }
});

test("the node API reads deploy finalization from the deploy finalization state", async () => {
    console.log("\n=== RUST DEPLOY FINALIZATION ===");

    const pendingStatus: DeployStatus = await readDeployStatus(
        RUST_PENDING_DEPLOY,
    );
    const finalizedBlockStatus: DeployStatus = await readDeployStatus(
        RUST_FINALIZED_BLOCK_DEPLOY,
    );
    const failedStatus: DeployStatus = await readDeployStatus(
        RUST_FAILED_DEPLOY,
    );
    const finalizedStatus: DeployStatus = await readDeployStatus(
        RUST_FINALIZED_DEPLOY,
    );
    const faultToleranceStatus: DeployStatus = await readDeployStatus(
        { blockHash: BLOCK_HASH, faultTolerance: FULL_FAULT_TOLERANCE },
    );

    console.log("    Pending:", pendingStatus);
    console.log("    Finalized block, pending deploy:", finalizedBlockStatus);
    console.log("    Finalized block, failed deploy:", failedStatus);
    console.log("    Finalized deploy:", finalizedStatus);
    console.log("    Fault tolerance only:", faultToleranceStatus);

    assert.equal(pendingStatus, DeployStatus.INCLUDED_IN_BLOCK);
    assert.equal(finalizedBlockStatus, DeployStatus.INCLUDED_IN_BLOCK);
    assert.equal(failedStatus, DeployStatus.FAILED);
    assert.equal(finalizedStatus, DeployStatus.FINALIZED);
    assert.equal(faultToleranceStatus, DeployStatus.INCLUDED_IN_BLOCK);
});

test("node api provider uses the Rust adapter when switching between networks", () => {
    console.log("\n=== PROVIDER FOLLOWS ACTIVE NETWORK ===");

    const apiClientManager: ApiClientManager =
        initApiClientManager(SCALA_NETWORK);

    const nodeApiProvider: NodeApiProvider =
        NodeApiProvider.getInstance(apiClientManager);

    assert.equal(nodeApiProvider.getCurrentNetwork().id, SCALA_NETWORK);
    assert.ok(nodeApiProvider.getApi() instanceof NodeApiAdapter);

    apiClientManager.switchNetwork(RUST_NETWORK);

    assert.equal(nodeApiProvider.getCurrentNetwork().id, RUST_NETWORK);
    assert.ok(nodeApiProvider.getApi() instanceof NodeApiAdapter);

    apiClientManager.close();
});

test("transfer gas reserve uses the Rust budget on either network", () => {
    console.log("\n=== TRANSFER GAS RESERVE USES THE RUST BUDGET ===");

    const apiClientManager: ApiClientManager =
        initApiClientManager(SCALA_NETWORK);

    NodeApiProvider.getInstance(apiClientManager);

    const firstDefaultReserve: bigint =
        ReservationAdapter.getTransferGasReserve();
    const firstPhloReserve: bigint = ReservationAdapter.getTransferGasReserve({
        phloLimit: 3,
        phloPrice: 2,
    });

    apiClientManager.switchNetwork(RUST_NETWORK);

    const secondDefaultReserve: bigint =
        ReservationAdapter.getTransferGasReserve();
    const secondWideReserve: bigint = ReservationAdapter.getTransferGasReserve({
        phloLimit: 3,
        phloPrice: WIDE_PHLO_PRICE,
    });

    assert.equal(firstDefaultReserve, secondDefaultReserve);
    assert.equal(firstPhloReserve, 6n);
    assert.equal(
        secondDefaultReserve,
        BigInt(DEFAULT_PHLO_LIMIT) * BigInt(DEFAULT_PHLO_PRICE),
    );
    assert.equal(secondWideReserve, MAX_PHLO_CHARGE);

    apiClientManager.close();
});

test("transfer gas reserve rejects phlo prices outside the active network bounds", () => {
    console.log("\n=== TRANSFER GAS RESERVE REJECTS INVALID PHLO ===");

    const apiClientManager: ApiClientManager =
        initApiClientManager(SCALA_NETWORK);

    NodeApiProvider.getInstance(apiClientManager);

    assert.throws(
        () =>
            ReservationAdapter.getTransferGasReserve({
                phloPrice: MAX_UINT256 + 1n,
            }),
        INVALID_TRANSFER_PHLO_PRICE_ERROR,
    );

    apiClientManager.switchNetwork(RUST_NETWORK);

    assert.throws(
        () => ReservationAdapter.getTransferGasReserve({ phloPrice: 0 }),
        INVALID_TRANSFER_PHLO_PRICE_ERROR,
    );
    assert.throws(
        () => ReservationAdapter.getTransferGasReserve({ phloPrice: "1.5" }),
        INVALID_TRANSFER_PHLO_PRICE_ERROR,
    );

    apiClientManager.close();
});

test("network context can be built for a network that is not active", () => {
    console.log("\n=== CONTEXT FOR A NON ACTIVE NETWORK ===");

    const apiClientManager: ApiClientManager =
        initApiClientManager(SCALA_NETWORK);

    const activeContext: INetworkContext =
        apiClientManager.createNetworkContext();

    const foreignContext: INetworkContext =
        apiClientManager.createNetworkContext(RUST_NETWORK);

    console.log("    Active context network:", activeContext.networkId);
    console.log("    Active context profile:", activeContext.api.getProfile());
    console.log("    Foreign context network:", foreignContext.networkId);
    console.log(
        "    Foreign context profile:",
        foreignContext.api.getProfile(),
    );

    assert.equal(activeContext.networkId, SCALA_NETWORK);
    assert.ok(activeContext.api instanceof NodeApiAdapter);
    assert.equal(foreignContext.networkId, RUST_NETWORK);
    assert.ok(foreignContext.api instanceof NodeApiAdapter);
    assert.equal(
        foreignContext.config.ValidatorURL,
        NETWORKS_CONFIG[RUST_NETWORK].ValidatorURL,
    );

    apiClientManager.close();
});

test("network context is a snapshot and survives a network switch", () => {
    console.log("\n=== CONTEXT IS A SNAPSHOT ===");

    const apiClientManager: ApiClientManager =
        initApiClientManager(SCALA_NETWORK);

    const context: INetworkContext = apiClientManager.createNetworkContext();
    const capturedApi: NodeApiAdapter = context.api;

    apiClientManager.switchNetwork(RUST_NETWORK);

    console.log(
        "    Manager network after switch:",
        apiClientManager.getCurrentNetworkId(),
    );
    console.log("    Context network:", context.networkId);
    console.log("    Context profile:", context.api.getProfile());
    console.log(
        "    Context clients replaced by switch:",
        context.clients.validator !== apiClientManager.getClients().validator,
    );

    assert.equal(apiClientManager.getCurrentNetworkId(), RUST_NETWORK);
    assert.equal(context.networkId, SCALA_NETWORK);
    assert.equal(context.api, capturedApi);
    assert.ok(context.api instanceof NodeApiAdapter);
    assert.notEqual(
        context.clients.validator,
        apiClientManager.getClients().validator,
    );

    apiClientManager.close();
});

test("deploy status poller keeps its own network context after a switch", () => {
    console.log("\n=== POLLER KEEPS ITS NETWORK ===");

    const apiClientManager: ApiClientManager =
        initApiClientManager(SCALA_NETWORK);

    const context: INetworkContext = apiClientManager.createNetworkContext();
    const poller: DeployStatusPoller = new DeployStatusPoller(context);

    apiClientManager.switchNetwork(RUST_NETWORK);

    console.log("    Active network:", apiClientManager.getCurrentNetworkId());
    console.log("    Poller network:", poller.getNetworkId());
    console.log("    Poller profile:", poller.getNodeApiProfile());
    console.log("    Poller api profile:", poller.getApi().getProfile());

    assert.equal(apiClientManager.getCurrentNetworkId(), RUST_NETWORK);
    assert.equal(poller.getNetworkId(), SCALA_NETWORK);
    assert.equal(poller.getNodeApiProfile(), NodeApiProfile.RUST);
    assert.equal(poller.getApi(), context.api);
    assert.ok(poller.getApi() instanceof NodeApiAdapter);

    apiClientManager.close();
});

test("network context for an unknown network throws", () => {
    console.log("\n=== CONTEXT FOR AN UNKNOWN NETWORK ===");

    const apiClientManager: ApiClientManager =
        initApiClientManager(SCALA_NETWORK);

    assert.throws(() => apiClientManager.createNetworkContext("ghost-network"));

    console.log("    Unknown network rejected");

    apiClientManager.close();
});
