import {
    DeployExecutionError,
    DeployVerdictError,
    DomainClosedError,
    PosResultUnavailableError,
} from "@domains/CustomError";
import { DeployStatus } from "@domains/Deploy";
import { matchesObserverDeployId } from "@domains/NodeApiAdapter/deployId";
import { getExecutionStatus } from "@domains/NodeApiAdapter/Rust";
import type ObserverClient from "@domains/ObserverClient";
import type { TPosResult } from "@domains/ReservationAdapter";
import type { IDeployConfirmedResult } from "@services/DeployStatusPoller";
import { ReadRateLimitError } from "@services/ReadRateLimiter";
import type { IDeployExecutionResult } from "@services/TransactionReservationsManager";
import { HTTP_NOT_FOUND_STATUS } from "@utils/constants";
import { getErrorResponse } from "@utils/functions";
import { isDeployVerdictStatus, isNonEmptyString, isRecord } from "@utils/guards";

const HTTP_GONE_STATUS = 410;

class UnverifiedPosBlockError extends Error {}

export default class PosResultReader {
    private confirmed?: IDeployConfirmedResult;
    private result?: Promise<TPosResult>;

    constructor(
        private readonly observer: ObserverClient,
        private readonly waitForExecution: () => Promise<IDeployExecutionResult>,
        private readonly signal: AbortSignal,
    ) {}

    private static readExprData(par: unknown, kind: string): unknown {
        if (!isRecord(par) || Object.keys(par).length !== 1) {
            return undefined;
        }

        const expr: unknown = par[kind];

        return isRecord(expr) && Object.keys(expr).length === 1 ? expr.data : undefined;
    }

    // Accept an empty placeholder or one recognized scalar, never another verdict.
    private static isSuccessPayload(value: unknown): boolean {
        if (!isRecord(value) || Array.isArray(value)) return false;
        const [kind] = Object.keys(value);
        if (kind === undefined) return true;

        const data = PosResultReader.readExprData(value, kind);
        switch (kind) {
            case "ExprString":
                return typeof data === "string";
            case "ExprInt":
            case "ExprBigInt":
                // The HTTP parser preserves integers outside the safe range as strings.
                return Number.isSafeInteger(data) ||
                    (typeof data === "string" && /^(0|-?[1-9]\d*)$/.test(data));
            default:
                return false;
        }
    }

    public static parse(response: unknown, blockHash?: string): TPosResult {
        if (!isRecord(response) || response.error !== undefined) {
            throw new Error("PoS result is missing at the deploy channel");
        }

        const { block, expr: exprs } = response;
        if ((blockHash !== undefined || block !== undefined) && (
            !isRecord(block) || Array.isArray(block) ||
            (blockHash !== undefined && block.blockHash !== blockHash) ||
            (block.isFinalized !== undefined && block.isFinalized !== true)
        )) {
            throw new UnverifiedPosBlockError("Unexpected block in the PoS result");
        }

        const tuple: unknown = Array.isArray(exprs) && exprs.length === 1
            ? PosResultReader.readExprData(exprs[0], "ExprTuple")
            : undefined;

        if (!Array.isArray(tuple) || tuple.length > 2) {
            throw new Error("PoS result is missing at the deploy channel");
        }

        const verdict: unknown = PosResultReader.readExprData(tuple[0], "ExprBool");

        if (typeof verdict !== "boolean") {
            throw new Error("PoS result has no boolean verdict");
        }

        if (tuple.length === 1) {
            return verdict ? { success: true } : { success: false };
        }

        if (verdict) {
            if (!PosResultReader.isSuccessPayload(tuple[1])) throw new Error("Unexpected PoS result payload");
            return { success: true };
        }

        const reason = PosResultReader.readExprData(tuple[1], "ExprString");
        if (typeof reason !== "string") throw new Error("Unexpected PoS result payload");
        return { success: false, reason };
    }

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
            return Object.freeze(PosResultReader.parse(response, hash));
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
