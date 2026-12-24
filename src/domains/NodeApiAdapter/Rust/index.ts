import { ReadRateLimitError } from "@services/ReadRateLimiter";
import NodeApiAdapter, { IDeployReadOptions, ValidatorProbe } from "@domains/NodeApiAdapter";
import { IGetBlocksParams } from "@domains/ObserverClient";
import { MAX_UINT256 } from "@utils/constants";
import {
    HTTP_NOT_FOUND_STATUS,
    getErrorResponse,
    getResponseDataField,
    isDeployTerminalStatus,
    isRecord,
} from "@utils/index";
import { ensureValid, validateBlockNumber } from "@utils/validators";
import { NodeApiProfile } from "@domains/NodeApiProfile";
import {
    DeployData,
    DeployStatus,
    IDeployInfo,
    IDeployStatusResult,
} from "@domains/Deploy";
import SignerService from "@services/Signer";

interface ISimpleExploreDeployRequest {
    term: string;
}

export enum DeployFinalizationState {
    FINALIZED = "Finalized",
    FAILED = "Failed",
    PENDING = "Pending",
    EXPIRED = "Expired",
}

interface IRustDeployInfo extends IDeployInfo {
    finalizationState?: DeployFinalizationState;
    isFinalized?: unknown;
    errored?: unknown;
    systemDeployError?: unknown;
}

// Deploy finality and the finality of this particular inclusion are independent.
export const getExecutionStatus = (deploy: IRustDeployInfo): "unavailable" | "failed" | "ok" => {
    if (
        (deploy.isFinalized !== undefined && deploy.isFinalized !== true) ||
        (deploy.errored !== undefined && typeof deploy.errored !== "boolean") ||
        (deploy.systemDeployError != null && typeof deploy.systemDeployError !== "string")
    ) {
        return "unavailable";
    }
    return deploy.errored || deploy.systemDeployError ? "failed" : "ok";
};

const LATEST_BLOCK_DEPTH: number = 1;

const LATEST_BLOCK_PARAMS: IGetBlocksParams = {
    depth: LATEST_BLOCK_DEPTH,
    view: "summary",
};

export default class RustNodeApiAdapter extends NodeApiAdapter {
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

    protected buildExploreDeployBody(
        term: string,
    ): ISimpleExploreDeployRequest {
        return { term };
    }

    protected getIncludedDeployStatus(
        deploy: IRustDeployInfo,
    ): IDeployStatusResult {
        switch (deploy.finalizationState) {
            case DeployFinalizationState.FINALIZED: {
                const execution = getExecutionStatus(deploy);
                if (execution === "unavailable") {
                    return { status: DeployStatus.FINALIZED, executionUnavailable: true };
                }
                return execution === "failed"
                    ? { status: DeployStatus.FINALIZED, executionFailed: true }
                    : { status: DeployStatus.FINALIZED };
            }
            case DeployFinalizationState.FAILED:
                return { status: DeployStatus.FAILED };
            case DeployFinalizationState.EXPIRED:
                return { status: DeployStatus.EXPIRED };
            default:
                return { status: DeployStatus.INCLUDED_IN_BLOCK };
        }
    }

    public isDeployFinalized(deploy: IRustDeployInfo): boolean {
        return (
            this.getIncludedDeployStatus(deploy).status ===
            DeployStatus.FINALIZED
        );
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

    protected getDeployStatusErrorResult(error: unknown): IDeployStatusResult {
        const response = getErrorResponse(error);

        if (
            response?.status === HTTP_NOT_FOUND_STATUS &&
            getResponseDataField(response, "error") === "deploy_not_found"
        ) {
            return { status: DeployStatus.DEPLOYING };
        }

        return super.getDeployStatusErrorResult(error);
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

    public async getLatestBlockNumber(): Promise<number> {
        // TODO(next-major): read a Rust block DTO checked by its guard once
        // ObserverClient.getBlocks types the response for both profiles.
        const [latestBlock]: unknown[] = await this.clients.observer.getBlocks(
            LATEST_BLOCK_PARAMS,
        );

        const blockNumber: unknown =
            isRecord(latestBlock) && isRecord(latestBlock.blockInfo)
                ? latestBlock.blockInfo.blockNumber
                : undefined;

        ensureValid(validateBlockNumber(blockNumber), {
            context: "RustNodeApiAdapter.getLatestBlockNumber",
        });

        return Number(blockNumber);
    }
}
