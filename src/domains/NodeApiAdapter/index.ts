import { IReadOptions, ReadRateLimitError } from "@services/ReadRateLimiter";
import { IBlockDto, IGetBlocksParams } from "@domains/ObserverClient";
import { NodeApiProfile } from "@domains/NodeApiProfile";
import {
    DeployData,
    DeployStatus,
    IDeployInfo,
    IDeployStatusResult,
} from "@domains/Deploy";
import {
    getErrorMessage,
    INVALID_BLOCK_NUMBER,
    MAX_CLASSIC_PHLO_PRICE,
    SCALA_FAULT_TOLERANCE_THRESHOLD,
} from "@utils/index";
import { GasFee } from "@config/index";
import { UnknownErrorReason } from "@domains/CustomError";
import SignerService from "@services/Signer";
import type { IApiClients } from "@domains/ApiClientManager";
import type { TransactionHistoryQueryData } from "@services/GraphqlParser";
import type { Pagination } from "@services/GraphqlParser/queryOptions";
import type { SignedResult } from "@services/Signer";

export interface IExploratoryDeployClient {
    submitExploratoryDeploy(body: unknown, options?: IReadOptions): Promise<unknown>;
}

export interface IDeployReadOptions extends IReadOptions {
    requireBlockHash?: boolean;
    propagateRateLimit?: boolean;
}

export type ValidatorProbe =
    | { verdict: IDeployStatusResult }
    | { verdict?: never; state: "Pending" | "Finalized" | "Failed" };

export default abstract class NodeApiAdapter {
    protected readonly clients: IApiClients;

    constructor(clients: IApiClients) {
        this.clients = clients;
    }

    public abstract getProfile(): NodeApiProfile;

    public getMaxPhloPrice(): bigint {
        return MAX_CLASSIC_PHLO_PRICE;
    }

    public toDeployPhloPrice(phloPrice: bigint): DeployData["phloPrice"] {
        return Number(phloPrice);
    }

    public serializeDeployData(deployData: DeployData): Uint8Array {
        return SignerService.deployDataProtobufSerialize(deployData);
    }

    public getTransferGasReserve(_maxPhloCharge: bigint): bigint {
        return GasFee.MAX;
    }

    public submitDeploy(deploy: SignedResult): Promise<unknown> {
        return this.clients.validator.submitDeploy(deploy);
    }

    protected getExploreDeployClient(): IExploratoryDeployClient {
        return this.clients.observer;
    }

    protected buildExploreDeployBody(term: string): unknown {
        return term;
    }

    public exploreDeploy(term: string, options?: IReadOptions): Promise<unknown> {
        return this.getExploreDeployClient().submitExploratoryDeploy(
            this.buildExploreDeployBody(term),
            options,
        );
    }

    public getDeploy(deployHash: string, signal?: AbortSignal, options?: IReadOptions): Promise<unknown> {
        return this.clients.observer.getDeploy(deployHash, signal, options);
    }

    public isDeployFinalized(deploy: IDeployInfo): boolean {
        return (deploy.faultTolerance ?? 0) >= SCALA_FAULT_TOLERANCE_THRESHOLD;
    }

    protected getIncludedDeployStatus(deploy: IDeployInfo): IDeployStatusResult {
        return {
            status: this.isDeployFinalized(deploy)
                ? DeployStatus.FINALIZED
                : DeployStatus.INCLUDED_IN_BLOCK,
        };
    }

    protected getDeployStatusErrorResult(
        error: unknown,
    ): IDeployStatusResult {
        return {
            status: DeployStatus.CHECK_ERROR,
            errorMessage: getErrorMessage(error, UnknownErrorReason.NODE_API),
        };
    }

    public getValidatorDeployStatus?(
        deployHash: string,
        signal?: AbortSignal,
        options?: IDeployReadOptions,
    ): Promise<ValidatorProbe | undefined>;

    public getObserverDeployStatus(
        deployHash: string,
        signal?: AbortSignal,
        options?: IDeployReadOptions,
    ): Promise<IDeployStatusResult> {
        return this.getDeployStatus(deployHash);
    }

    public async getDeployStatus(
        deployHash: string,
    ): Promise<IDeployStatusResult> {
        return this.readDeployStatus(deployHash);
    }

    protected async readDeployStatus(
        deployHash: string,
        signal?: AbortSignal,
        options?: IDeployReadOptions,
    ): Promise<IDeployStatusResult & { blockHash?: string }> {
        try {
            const deploy = (await this.getDeploy(deployHash, signal, options)) as IDeployInfo;

            if (options?.requireBlockHash && deploy?.deployId !== undefined && (
                typeof deploy.deployId !== "string" ||
                deploy.deployId.toLowerCase() !== deployHash.toLowerCase()
            )) {
                return {
                    status: DeployStatus.CHECK_ERROR,
                    errorMessage: "Observer returned a different deploy",
                };
            }

            const blockHash = deploy?.blockHash;
            if (!blockHash || (options?.requireBlockHash && (typeof blockHash !== "string" || !blockHash.trim()))) {
                return {
                    status: DeployStatus.DEPLOYING,
                };
            }

            const status = this.getIncludedDeployStatus(deploy);
            return options?.requireBlockHash && typeof blockHash === "string"
                ? { ...status, blockHash }
                : status;
        } catch (error) {
            if (options?.propagateRateLimit && error instanceof ReadRateLimitError) {
                throw error;
            }

            return this.getDeployStatusErrorResult(error);
        }
    }

    public getBlock(blockHash: string): Promise<IBlockDto> {
        return this.clients.observer.getBlock(blockHash);
    }

    public getBlocks(params?: IGetBlocksParams): Promise<IBlockDto[]> {
        return this.clients.observer.getBlocks(params);
    }

    public async getLatestBlockNumber(): Promise<number> {
        const [latestBlock]: IBlockDto[] = await this.getBlocks();

        return latestBlock?.blockNumber ?? INVALID_BLOCK_NUMBER;
    }

    public getValidatorStatus(): Promise<unknown> {
        return this.clients.validator.getStatus();
    }

    public getValidatorApiStatus(): Promise<unknown> {
        return this.clients.validator.getApiStatus();
    }

    public getTransactionHistory(
        address: string,
        publicKey: string,
        pagination: Pagination = {},
    ): Promise<TransactionHistoryQueryData> {
        return this.clients.indexer.getTransactionHistory(
            address,
            publicKey,
            pagination,
        );
    }
}
