import {
    DeployExecutionError,
    DeployVerdictError,
    DomainClosedError,
    PosResultUnavailableError,
} from "@domains/CustomError";
import { DeployStatus } from "@domains/Deploy";
import type { TPosResult } from "@domains/Deploy/posResult";
import { matchesObserverDeployId } from "@domains/NodeApiAdapter/deployId";
import { getExecutionStatus } from "@domains/NodeApiAdapter/Rust";
import type ObserverClient from "@domains/ObserverClient";
import type { IDeployConfirmedResult } from "@services/DeployStatusPoller";
import { ReadRateLimitError } from "@services/ReadRateLimiter";
import type { IDeployExecutionResult } from "@services/TransactionReservationsManager";
import { HTTP_NOT_FOUND_STATUS } from "@utils/constants";
import { getErrorResponse } from "@utils/functions";
import { isDeployVerdictStatus, isNonEmptyString, isRecord } from "@utils/guards";
import { parsePosResult, UnverifiedPosBlockError } from "./posResult";

const HTTP_GONE_STATUS = 410;

export default class PosResultReader {
    private confirmed?: IDeployConfirmedResult;
    private result?: Promise<TPosResult>;

    constructor(
        private readonly observer: ObserverClient,
        private readonly waitForExecution: () => Promise<IDeployExecutionResult>,
        private readonly signal: AbortSignal,
    ) {}

    private static ensureExecuted(deployId: string, execution: IDeployExecutionResult["execution"]): void {
        if (execution === "failed") throw new DeployExecutionError(deployId);
        if (execution !== "ok") throw new PosResultUnavailableError(deployId);
    }

    private async getFinalizedBlockHash(deployId: string): Promise<string> {
        const deploy = await this.observer.getDeploy(deployId, this.signal);
        if (!isRecord(deploy) || !matchesObserverDeployId(deploy.deployId, deployId)) {
            throw new PosResultUnavailableError(deployId);
        }
        if (isDeployVerdictStatus(deploy.finalizationState)) {
            throw new DeployVerdictError(deployId, deploy.finalizationState);
        }
        if (deploy.finalizationState !== DeployStatus.FINALIZED || !isNonEmptyString(deploy.blockHash)) {
            throw new PosResultUnavailableError(deployId);
        }
        PosResultReader.ensureExecuted(deployId, getExecutionStatus(deploy));
        return deploy.blockHash;
    }

    private async read(): Promise<TPosResult> {
        if (!this.confirmed) {
            const { deployId, blockHash, execution } = await this.waitForExecution();
            // An unverified inclusion requires a fresh observer lookup on retry.
            this.confirmed = execution === "ok" ? { deployId, blockHash } : { deployId };
            PosResultReader.ensureExecuted(deployId, execution);
        }
        const { deployId, blockHash } = this.confirmed;
        try {
            const hash = isNonEmptyString(blockHash) ? blockHash : await this.getFinalizedBlockHash(deployId);
            const response = await this.observer.getDataAtNameByBlockHash(
                { name: { UnforgDeploy: { data: deployId } }, blockHash: hash },
                { signal: this.signal },
            );
            if (this.signal.aborted) throw new DomainClosedError("ReservationAdapter");
            return Object.freeze(parsePosResult(response, hash));
        } catch (error) {
            if (this.signal.aborted) throw new DomainClosedError("ReservationAdapter");
            if (error instanceof DeployExecutionError || error instanceof DeployVerdictError) throw error;
            const status = getErrorResponse(error)?.status;
            if (error instanceof UnverifiedPosBlockError ||
                status === HTTP_NOT_FOUND_STATUS || status === HTTP_GONE_STATUS) {
                this.confirmed = { deployId };
            }
            throw new PosResultUnavailableError(
                deployId,
                error instanceof ReadRateLimitError ? error : undefined,
            );
        }
    }

    public readonly getPosResult = (): Promise<TPosResult> => {
        if (this.signal.aborted) return Promise.reject(new DomainClosedError("ReservationAdapter"));
        this.result ??= this.read().catch((error) => {
            if (error instanceof PosResultUnavailableError) this.result = undefined;
            throw error;
        });
        return this.result;
    };
}
