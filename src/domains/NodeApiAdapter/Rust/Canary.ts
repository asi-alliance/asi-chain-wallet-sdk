import { DeployStatus, IDeployStatusResult } from "@domains/Deploy";
import type { IDeployReadOptions } from "@domains/NodeApiAdapter";
import { ReadRateLimitError } from "@services/ReadRateLimiter";
import SignerService, { SignedResult } from "@services/Signer";
import RustNodeApiAdapter from "./index";

export default class CanaryNodeApiAdapter extends RustNodeApiAdapter {
    public readonly rustCanary = true;

    public submitDeploy(deploy: SignedResult): Promise<unknown> {
        return this.clients.validator.submitDeploy(SignerService.canaryDeployRequest(deploy));
    }

    // Both getDeployStatus and the background scheduler read this method.
    public async getObserverDeployStatus(
        deployHash: string,
        signal?: AbortSignal,
        options?: IDeployReadOptions,
    ): Promise<IDeployStatusResult & { blockHash?: string }> {
        try {
            const observer = this.clients.observer;
            const finalization = await observer.getDeployFinalization(deployHash, signal, options);
            switch (finalization.state) {
                case DeployStatus.FAILED:
                case DeployStatus.EXPIRED:
                case DeployStatus.REJECTED:
                    return { status: finalization.state };
                case "Pending":
                case DeployStatus.FINALIZED:
                    break;
                default:
                    throw new Error("Unknown deploy finalization state");
            }

            const execution = await observer.getDeployExecution(deployHash, signal, options);
            if (execution.deployId !== deployHash) {
                throw new Error("Execution receipt deploy ID mismatch");
            }
            if (execution.status === "notRetained") {
                throw new Error("Deploy execution receipt is no longer retained");
            }
            if (execution.status === "rejected") {
                return { status: DeployStatus.REJECTED };
            }
            if (execution.status === "unknown" || execution.status === "pending") {
                return { status: DeployStatus.DEPLOYING };
            }
            if (execution.status === "ordered") {
                return { status: DeployStatus.INCLUDED_IN_BLOCK };
            }
            const { blockHash, receipt } = execution;
            if (execution.status !== "executed" || typeof blockHash !== "string" ||
                !blockHash.trim() || !receipt) {
                throw new Error("Missing or unknown deploy execution receipt");
            }
            if (![
                "NotRun", "Completed", "UserFailure", "Exhausted", "Conflicted", "Overdrawn", "Voided",
            ].includes(receipt.outcome)) {
                throw new Error("Unknown deploy execution outcome");
            }
            if (finalization.state !== DeployStatus.FINALIZED ||
                blockHash !== finalization.latest_block_hash) {
                return { status: DeployStatus.INCLUDED_IN_BLOCK, blockHash };
            }
            return receipt.outcome === "Completed"
                ? { status: DeployStatus.FINALIZED, blockHash }
                : { status: DeployStatus.FAILED, detail: receipt.outcome, blockHash };
        } catch (error) {
            if (options?.propagateRateLimit && error instanceof ReadRateLimitError) {
                throw error;
            }

            return this.getDeployStatusErrorResult(error);
        }
    }
}
