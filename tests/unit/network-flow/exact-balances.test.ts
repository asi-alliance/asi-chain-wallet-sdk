import test from "node:test";
import assert from "node:assert/strict";

import Asset, { DEFAULT_ASSET } from "@domains/Asset";
import { BalanceUnavailableError } from "@domains/CustomError";
import { INetworkConfig, INetworkRecord } from "@domains/Network";
import NodeApiAdapter from "@domains/NodeApiAdapter";
import NodeApiProvider from "@domains/NodeApiProvider";
import { NodeApiProfile } from "@domains/NodeApiProfile";
import { Address } from "@domains/Wallet";
import { createApiClients } from "@fabrics/apiClients";
import { createNodeApiAdapter } from "@fabrics/nodeApiAdapter";
import AssetsService, { IBalanceData } from "@services/AssetsService";
import DeployService from "@services/DeployService";
import HttpResponseParser from "@services/HttpResponseParser";
import KeysManager from "@services/KeysManager";
import type { IReadOptions } from "@services/ReadRateLimiter";
import WalletsService from "@services/Wallets";
import { MAX_INT64, MAX_UINT256 } from "@utils/constants";
import { IPrecisionNode, startPrecisionNode } from "./precisionNode";

interface IExploreResponse {
    expr: unknown;
}

const NATIVE_ASSET_ID: string = "native";
const NATIVE_ASSET_NAME: string = "ASI";

const NATIVE_TOKEN_DECIMALS: number[] = [8, 18];

const INTEGER_EXPR_TAGS: string[] = ["ExprInt", "ExprBigInt"];

const FIRST_UNSAFE_INTEGER: string = "9007199254740993";
const FIRST_ABOVE_INT64: bigint = MAX_INT64 + 1n;
const SMALL_BALANCE: number = 42;

const RAW_BALANCES: string[] = [
    "0",
    String(SMALL_BALANCE),
    FIRST_UNSAFE_INTEGER,
    FIRST_ABOVE_INT64.toString(),
    "10000000000000000000",
    MAX_UINT256.toString(),
];

const INVALID_BALANCE_VALUES: unknown[] = [
    null,
    true,
    -1,
    1.5,
    Number.MAX_SAFE_INTEGER + 1,
    "-1",
    "1.5",
    "1.0",
    "1e19",
    (MAX_UINT256 + 1n).toString(),
];

const NON_CANONICAL_RAW_BALANCES: string[] = [
    "-0",
    '"00"',
    '"01"',
    "1.0",
    "100.0",
    "1e2",
    "1.00000000000000001",
];

const UNAVAILABLE_BALANCE_EXPRS: unknown[] = [
    [],
    undefined,
    [null],
    [{ ExprInt: null }],
    [{ ExprBigInt: null }],
    [{ ExprInt: null, ExprBigInt: null }],
    [{ ExprString: null }],
    [{ ExprString: { data: "unavailable" } }],
    [{ ExprString: { data: "" } }],
    [{ ExprString: { data: 42 } }],
    [{ ExprString: { data: { toString: null } } }],
    ...INVALID_BALANCE_VALUES.map((data: unknown) => [
        { ExprBigInt: { data } },
    ]),
];

const address: Address = WalletsService.deriveAddressFromPublicKey(
    KeysManager.generateKeyPair().publicKey,
);

const nodeApiProvider: NodeApiProvider = {
    getApi: () => ({ getProfile: () => NodeApiProfile.RUST }),
} as unknown as NodeApiProvider;

class StubDeployService extends DeployService {
    private readonly expr: unknown;

    constructor(expr: unknown) {
        super(nodeApiProvider);

        this.expr = expr;
    }

    public async exploreDeployData(): Promise<unknown> {
        return this.expr;
    }
}

const createAsset = (decimals?: number): Asset =>
    new Asset({ id: NATIVE_ASSET_ID, name: NATIVE_ASSET_NAME, decimals });

const getBalance = (expr: unknown, asset: Asset): Promise<IBalanceData> => {
    const assetsService: AssetsService = new AssetsService(
        new StubDeployService(expr),
        nodeApiProvider,
    );

    return assetsService.getBalance(address, asset);
};

const parseExpr = (json: string): unknown => {
    const response: IExploreResponse = HttpResponseParser.parseExploratoryDeployResponse(
        json,
    ) as IExploreResponse;

    return response.expr;
};

test("native balances use the precision and balance term of the injected network", async (t) => {
    console.log("\n=== NATIVE BALANCES USE THE INJECTED NETWORK ===");

    const cases = [
        {
            profile: NodeApiProfile.SCALA,
            decimals: 8,
            expr: [{ ExprInt: { data: SMALL_BALANCE } }],
            amount: BigInt(SMALL_BALANCE),
            registry: "rho:rchain:asiVault",
        },
        {
            profile: NodeApiProfile.RUST,
            decimals: 8,
            expr: [{ ExprBigInt: { data: String(SMALL_BALANCE) } }],
            amount: BigInt(SMALL_BALANCE),
            registry: "rho:vault:system",
        },
        {
            profile: NodeApiProfile.RUST,
            decimals: 18,
            expr: [{ ExprBigInt: { data: MAX_UINT256.toString() } }],
            amount: MAX_UINT256,
            registry: "rho:vault:system",
        },
    ];

    for (const { profile, decimals, expr, amount, registry } of cases) {
        const network: INetworkRecord = {
            id: profile,
            name: profile,
            isDefault: true,
            config: {
                ValidatorURL: "http://validator.test",
                ReadOnlyURL: "http://observer.test",
                IndexerURL: "http://indexer.test",
                nodeApiProfile: profile,
                nativeTokenDecimals: decimals,
            },
        };
        const provider: NodeApiProvider = {
            getCurrentNetwork: () => network,
            getApi: () => ({ getProfile: () => profile }),
        } as unknown as NodeApiProvider;
        const deployService: DeployService = new DeployService(provider);
        const exploreDeploy = t.mock.method(
            deployService,
            "exploreDeployData",
            async (_term: string, _options?: IReadOptions) => expr,
        );
        const assetsService: AssetsService = new AssetsService(
            deployService,
            provider,
        );
        const options: IReadOptions = { background: true };

        const balance: IBalanceData = await assetsService.getNativeBalance(
            address,
            options,
        );

        assert.equal(balance.amount, amount);
        assert.equal(balance.asset.getId(), DEFAULT_ASSET.getId());
        assert.equal(balance.asset.getName(), DEFAULT_ASSET.getName());
        assert.equal(balance.asset.getContractAddress(), null);
        assert.equal(balance.asset.getDecimals(), decimals);
        assert.equal(exploreDeploy.mock.callCount(), 1);
        assert.ok(exploreDeploy.mock.calls[0].arguments[0].includes(registry));
        assert.equal(exploreDeploy.mock.calls[0].arguments[1], options);
    }
});

test("balances preserve old and new HTTP integer representations in base units", async () => {
    console.log("\n=== EXACT BALANCES ===");

    for (const decimals of NATIVE_TOKEN_DECIMALS) {
        const asset: Asset = createAsset(decimals);

        for (const raw of RAW_BALANCES) {
            for (const tag of INTEGER_EXPR_TAGS) {
                const expr: unknown = parseExpr(
                    JSON.stringify({ expr: [{ [tag]: { data: raw } }] }),
                );

                const balance: IBalanceData = await getBalance(expr, asset);

                assert.equal(balance.amount, BigInt(raw));
                assert.equal(balance.asset, asset);
            }
        }

        const legacyExpr: unknown = parseExpr(
            `{"expr":[{"ExprInt":{"data":${FIRST_UNSAFE_INTEGER}}}]}`,
        );

        const legacyBalance: IBalanceData = await getBalance(legacyExpr, asset);
        const numericBalance: IBalanceData = await getBalance(
            [{ ExprInt: { data: SMALL_BALANCE } }],
            asset,
        );

        console.log("    Decimals:", decimals);
        console.log("    Legacy JSON number:", legacyBalance.amount.toString());

        assert.equal(legacyBalance.amount, BigInt(FIRST_UNSAFE_INTEGER));
        assert.equal(numericBalance.amount, BigInt(SMALL_BALANCE));
    }
});

test("Scala and Rust validate raw HTTP balances and preserve exact integers", async (t) => {
    console.log("\n=== EXACT HTTP BALANCES BY NODE PROFILE ===");

    const node: IPrecisionNode = await startPrecisionNode(18);
    t.after(() => node.close());

    const cases = [
        {
            profile: NodeApiProfile.SCALA,
            decimals: 8,
            tag: "ExprInt",
            wideBalance: BigInt(FIRST_UNSAFE_INTEGER),
        },
        {
            profile: NodeApiProfile.RUST,
            decimals: 18,
            tag: "ExprBigInt",
            wideBalance: MAX_UINT256,
        },
    ];
    const invalidBalances: string[] = [
        ...NON_CANONICAL_RAW_BALANCES,
        (MAX_UINT256 + 1n).toString(),
    ];

    for (const { profile, decimals, tag, wideBalance } of cases) {
        await t.test(profile, async () => {
            const config: INetworkConfig = {
                ...node.config,
                nodeApiProfile: profile,
                nativeTokenDecimals: decimals,
            };
            const api: NodeApiAdapter = createNodeApiAdapter(
                profile,
                createApiClients(config),
            );
            const provider: NodeApiProvider = {
                getApi: () => api,
            } as unknown as NodeApiProvider;
            const assetsService: AssetsService = new AssetsService(
                new DeployService(provider),
                provider,
            );
            const asset: Asset = createAsset(decimals);

            for (const raw of invalidBalances) {
                console.log(`    Rejecting ${tag} data:`, raw);

                node.setRawExploreResponse(
                    `{"expr":[{"${tag}":{"data":${raw}}}]}`,
                );

                await assert.rejects(
                    assetsService.getBalance(address, asset),
                    BalanceUnavailableError,
                );
            }

            node.setRawExploreResponse(`{
                "expr": [{ "${tag}": { "data": 42 } }, { "${tag}": { "data": 01.0 } }]
            }`);

            await assert.rejects(
                assetsService.getBalance(address, asset),
                BalanceUnavailableError,
            );

            const validBalances = [
                { raw: "0", amount: 0n },
                { raw: '"0"', amount: 0n },
                { raw: wideBalance.toString(), amount: wideBalance },
                {
                    raw: JSON.stringify(wideBalance.toString()),
                    amount: wideBalance,
                },
            ];

            for (const { raw, amount } of validBalances) {
                node.setRawExploreResponse(
                    `{"expr":[{"${tag}":{"data":${raw}}}]}`,
                );

                const balance: IBalanceData = await assetsService.getBalance(
                    address,
                    asset,
                );

                assert.equal(balance.amount, amount);
            }
        });
    }
});

test("unavailable or inexact balances remain errors instead of zero", async () => {
    console.log("\n=== UNAVAILABLE BALANCES ARE ERRORS ===");

    const asset: Asset = createAsset();

    for (const expr of UNAVAILABLE_BALANCE_EXPRS) {
        console.log("    Rejecting:", String(JSON.stringify(expr)));

        await assert.rejects(getBalance(expr, asset), BalanceUnavailableError);
    }
});
