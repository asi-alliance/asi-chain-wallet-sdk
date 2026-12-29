import {
    DeployExecutionError,
    DeployVerdictError,
    DomainClosedError,
    PosResultUnavailableError,
    UnsupportedValidatorOperationError,
} from "@domains/CustomError";
import { DeployStatus } from "@domains/Deploy";
import { parsePosResult, TPosResult, UnverifiedPosBlockError } from "@domains/Deploy/posResult";
import { matchesObserverDeployId } from "@domains/NodeApiAdapter/deployId";
import { getExecutionStatus } from "@domains/NodeApiAdapter/Rust";
import { NodeApiProfile } from "@domains/NodeApiProfile";
import ObserverClient, { IDataAtNameByBlockHashBody } from "@domains/ObserverClient";
import type { IDeployConfirmedResult } from "@services/DeployStatusPoller";
import { ReadRateLimitError } from "@services/ReadRateLimiter";
import { HTTP_NOT_FOUND_STATUS } from "@utils/constants";
import { getErrorResponse } from "@utils/functions";
import { isDeployVerdictStatus, isNonEmptyString, isRecord } from "@utils/guards";

const HTTP_GONE_STATUS = 410;

export const ensureValidatorProfile = (profile: NodeApiProfile): void => {
    if (profile !== NodeApiProfile.RUST) {
        throw new UnsupportedValidatorOperationError();
    }
};

const getFinalizedBlockHash = async (
    observer: ObserverClient,
    deployId: string,
    signal: AbortSignal,
): Promise<string> => {
    const deploy = await observer.getDeploy(deployId, signal);
    if (!isRecord(deploy) || !matchesObserverDeployId(deploy.deployId, deployId)) {
        throw new PosResultUnavailableError(deployId);
    }
    if (isDeployVerdictStatus(deploy.finalizationState)) {
        throw new DeployVerdictError(deployId, deploy.finalizationState);
    }
    if (deploy.finalizationState !== DeployStatus.FINALIZED || !isNonEmptyString(deploy.blockHash)) {
        throw new PosResultUnavailableError(deployId);
    }
    const execution = getExecutionStatus(deploy);
    if (execution === "unavailable") throw new PosResultUnavailableError(deployId);
    if (execution === "failed") throw new DeployExecutionError(deployId);
    return deploy.blockHash;
};

export const createPosResultReader = (
    observer: ObserverClient,
    waitForExecution: () => Promise<IDeployConfirmedResult>,
    signal: AbortSignal,
): (() => Promise<TPosResult>) => {
    let confirmed: IDeployConfirmedResult | undefined;
    let result: Promise<TPosResult> | undefined;

    const read = async (): Promise<TPosResult> => {
        confirmed ??= await waitForExecution();
        const { deployId, blockHash } = confirmed;
        try {
            const body: IDataAtNameByBlockHashBody = {
                name: { UnforgDeploy: { data: deployId } },
                blockHash: isNonEmptyString(blockHash)
                    ? blockHash
                    : await getFinalizedBlockHash(observer, deployId, signal),
            };
            const response = await observer.getDataAtNameByBlockHash(body, { signal });
            if (signal.aborted) throw new DomainClosedError("ReservationAdapter");
            return Object.freeze(parsePosResult(response, body.blockHash));
        } catch (error) {
            if (signal.aborted) throw new DomainClosedError("ReservationAdapter");
            if (error instanceof DeployExecutionError || error instanceof DeployVerdictError) throw error;
            const status = getErrorResponse(error)?.status;
            if (error instanceof UnverifiedPosBlockError ||
                status === HTTP_NOT_FOUND_STATUS || status === HTTP_GONE_STATUS) {
                confirmed = { deployId };
            }
            throw new PosResultUnavailableError(
                deployId,
                error instanceof ReadRateLimitError ? error : undefined,
            );
        }
    };

    return () => {
        if (signal.aborted) return Promise.reject(new DomainClosedError("ReservationAdapter"));
        result ??= read().catch((error) => {
            if (error instanceof PosResultUnavailableError) {
                // A conflicting monitor snapshot confirms the deploy only. Recheck its block on retry.
                confirmed ??= { deployId: error.deployId };
                result = undefined;
            }
            throw error;
        });
        return result;
    };
};
