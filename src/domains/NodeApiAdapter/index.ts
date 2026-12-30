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
    getErrorResponse,
    getResponseDataField,
    HTTP_NOT_FOUND_STATUS,
    isDeployTerminalStatus,
    isRecord,
    MAX_UINT256,
} from "@utils/index";
import { ensureValid, validateBlockNumber } from "@utils/validators";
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

export enum DeployFinalizationState {
    FINALIZED = "Finalized",
    FAILED = "Failed",
    PENDING = "Pending",
    EXPIRED = "Expired",
}

interface INodeDeployInfo extends IDeployInfo {
    finalizationState?: DeployFinalizationState;
}

const LATEST_BLOCK_DEPTH: number = 1;

const LATEST_BLOCK_PARAMS: IGetBlocksParams = {
    depth: LATEST_BLOCK_DEPTH,
    view: "summary",
};

export default class NodeApiAdapter {
    protected readonly clients: IApiClients;

    constructor(clients: IApiClients) {
        this.clients = clients;
    }

    public getProfile(): NodeApiProfile {
        return NodeApiProfile.RUST;
    }

    public getMaxPhloPrice(): bigint {
        return MAX_UINT256;
    }

    public toDeployPhloPrice(phloPrice: bigint): DeployData["phloPrice"] {
        return phloPrice.toString();
    }

    public serializeDeployData(deployData: DeployData): Uint8Array {
        return SignerService.deployDataUint256ProtobufSerialize(deployData);
    }

    public getTransferGasReserve(maxPhloCharge: bigint): bigint {
        return maxPhloCharge;
    }

    public submitDeploy(deploy: SignedResult): Promise<unknown> {
        return this.clients.validator.submitDeploy(deploy);
    }

    protected getExploreDeployClient(): IExploratoryDeployClient {
        return this.clients.observer;
    }

    protected buildExploreDeployBody(term: string): unknown {
        return { term };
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

    protected getIncludedDeployStatus(
        deploy: INodeDeployInfo,
    ): IDeployStatusResult {
        switch (deploy.finalizationState) {
            case DeployFinalizationState.FINALIZED:
                return { status: DeployStatus.FINALIZED };
            case DeployFinalizationState.FAILED:
                return { status: DeployStatus.FAILED };
            case DeployFinalizationState.EXPIRED:
                return { status: DeployStatus.EXPIRED };
            default:
                return { status: DeployStatus.INCLUDED_IN_BLOCK };
        }
    }

    public isDeployFinalized(deploy: INodeDeployInfo): boolean {
        return (
            this.getIncludedDeployStatus(deploy).status ===
            DeployStatus.FINALIZED
        );
    }

    protected getDeployStatusErrorResult(
        error: unknown,
    ): IDeployStatusResult {
        const response = getErrorResponse(error);

        if (
            response?.status === HTTP_NOT_FOUND_STATUS &&
            getResponseDataField(response, "error") === "deploy_not_found"
        ) {
            return { status: DeployStatus.DEPLOYING };
        }

        return {
            status: DeployStatus.CHECK_ERROR,
            errorMessage: getErrorMessage(error, UnknownErrorReason.NODE_API),
        };
    }

    public async getValidatorDeployStatus(
        deployHash: string,
        signal?: AbortSignal,
        options?: IDeployReadOptions,
    ): Promise<ValidatorProbe | undefined> {
        let answer: unknown;

        try {
            answer = await this.clients.validator.getDeployFinalizationStatus(
                deployHash,
                signal,
                options,
            );
        } catch (error) {
            if (options?.propagateRateLimit && error instanceof ReadRateLimitError) {
                throw error;
            }

            return undefined;
        }

        if (!isRecord(answer)) {
            return undefined;
        }

        switch (answer.state) {
            case DeployStatus.REJECTED:
            case DeployStatus.EXPIRED:
                return {
                    verdict:
                        typeof answer.detail === "string" && answer.detail
                            ? { status: answer.state, detail: answer.detail }
                            : { status: answer.state },
                };
            case DeployFinalizationState.PENDING:
            case DeployFinalizationState.FINALIZED:
            case DeployFinalizationState.FAILED:
                return { state: answer.state };
            default:
                return undefined;
        }
    }

    public getObserverDeployStatus(
        deployHash: string,
        signal?: AbortSignal,
        options?: IDeployReadOptions,
    ): Promise<IDeployStatusResult & { blockHash?: string }> {
        return this.readDeployStatus(deployHash, signal, options);
    }

    public getDeployStatus(deployHash: string): Promise<IDeployStatusResult> {
        const validator = this.getValidatorDeployStatus(deployHash);
        const observedStatus = this.getObserverDeployStatus(deployHash);

        return new Promise<IDeployStatusResult>((resolve) => {
            void observedStatus.then((status) => {
                if (isDeployTerminalStatus(status.status)) {
                    resolve(status);
                }
            });

            void validator.then((probe) => {
                if (probe?.verdict) {
                    resolve(probe.verdict);
                }
            });

            void Promise.all([validator, observedStatus]).then(
                ([probe, observed]) => resolve(probe?.verdict ?? observed),
            );
        });
    }

    protected async readDeployStatus(
        deployHash: string,
        signal?: AbortSignal,
        options?: IDeployReadOptions,
    ): Promise<IDeployStatusResult & { blockHash?: string }> {
        try {
            const deploy = (await this.getDeploy(deployHash, signal, options)) as INodeDeployInfo;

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
        const [latestBlock]: unknown[] = await this.clients.observer.getBlocks(
            LATEST_BLOCK_PARAMS,
        );

        const blockNumber: unknown =
            isRecord(latestBlock) && isRecord(latestBlock.blockInfo)
                ? latestBlock.blockInfo.blockNumber
                : undefined;

        ensureValid(validateBlockNumber(blockNumber), {
            context: "NodeApiAdapter.getLatestBlockNumber",
        });

        return Number(blockNumber);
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
