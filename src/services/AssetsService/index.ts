import { IReadOptions } from "@services/ReadRateLimiter";
import Asset, { getNativeAsset } from "@domains/Asset";
import { IDeployTermFactory } from "@domains/Deploy/factory";
import NodeApiProvider from "@domains/NodeApiProvider";
import { Address } from "@domains/Wallet";
import {
    ApiRequestError,
    BalanceUnavailableError,
    UnknownErrorReason,
} from "@domains/CustomError";
import {
    getErrorMessage,
    isRecord,
    isUint256,
    validateAddress,
} from "@utils/index";
import { createDeployTermFactory } from "@fabrics/deployTermFactory";
import DeployService from "@services/DeployService";

export interface IBalanceData {
    amount: bigint;
    asset: Asset;
}

interface IExploreExprData {
    data?: unknown;
}

interface IExploreExprItem {
    ExprInt?: IExploreExprData | null;
    ExprBigInt?: IExploreExprData | null;
    ExprString?: IExploreExprData | null;
}

export default class AssetsService {
    private readonly deployService: DeployService;
    private readonly nodeApiProvider: NodeApiProvider;

    constructor(
        deployService: DeployService,
        nodeApiProvider?: NodeApiProvider,
    ) {
        this.deployService = deployService;
        this.nodeApiProvider = nodeApiProvider ?? NodeApiProvider.getInstance();
    }

    private get terms(): IDeployTermFactory {
        const api = this.nodeApiProvider.getApi();
        return createDeployTermFactory(api.getProfile(), api.rustCanary);
    }

    public async getBalance(
        address: Address,
        asset: Asset,
        options?: IReadOptions,
    ): Promise<IBalanceData> {
        const validation = validateAddress(address);

        if (!validation.isValid) {
            throw new Error(
                `AssetsService.getBalance: Invalid address: ${validation.errorCode ?? "UNKNOWN"}`,
            );
        }

        const checkBalanceDeploy = this.terms.createCheckBalanceDeploy(address);

        let expr: IExploreExprItem[] | undefined;

        try {
            expr =
                await this.deployService.exploreDeployData(checkBalanceDeploy, options);
        } catch (error) {
            throw new BalanceUnavailableError(
                address,
                getErrorMessage(error, UnknownErrorReason.NODE_API),
                error instanceof ApiRequestError ? error : undefined,
            );
        }

        const firstExpr: IExploreExprItem | undefined = expr?.[0];

        const integerExpr: IExploreExprData | null | undefined =
            firstExpr?.ExprInt ?? firstExpr?.ExprBigInt;

        if (isRecord(integerExpr)) {
            const rawAmount: unknown = integerExpr.data;
            const isNegativeZero: boolean = Object.is(rawAmount, -0);

            if (
                isNegativeZero ||
                typeof rawAmount === "bigint" ||
                !isUint256(rawAmount)
            ) {
                const reportedValue: string | undefined = isNegativeZero
                    ? "-0"
                    : JSON.stringify(
                          typeof rawAmount === "bigint"
                              ? rawAmount.toString()
                              : rawAmount,
                      );

                throw new BalanceUnavailableError(
                    address,
                    `the node returned an unexpected balance value: ${reportedValue}`,
                );
            }

            return { amount: BigInt(rawAmount), asset };
        }

        const stringExpr: IExploreExprData | null | undefined =
            firstExpr?.ExprString;

        if (isRecord(stringExpr)) {
            const vaultError: unknown = stringExpr.data;

            throw new BalanceUnavailableError(
                address,
                typeof vaultError === "string" && vaultError
                    ? vaultError
                    : "the vault returned an empty or malformed error",
            );
        }

        throw new BalanceUnavailableError(
            address,
            "the node returned no balance expression",
        );
    }

    public async getNativeBalance(
        address: Address,
        options?: IReadOptions,
    ): Promise<IBalanceData> {
        const asset: Asset = getNativeAsset(
            this.nodeApiProvider.getCurrentNetwork().config,
        );

        return this.getBalance(address, asset, options);
    }
}
