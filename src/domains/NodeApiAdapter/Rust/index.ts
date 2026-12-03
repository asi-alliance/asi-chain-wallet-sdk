import NodeApiAdapter from "@domains/NodeApiAdapter";
import { NodeApiProfile } from "@domains/NodeApiProfile";
import { DeployStatus, IDeployInfo, IDeployStatusResult } from "@domains/Deploy";
import { getErrorMessage } from "@utils/index";
import { UnknownErrorReason } from "@domains/CustomError";

interface ISimpleExploreDeployRequest {
    term: string;
}

export default class RustNodeApiAdapter extends NodeApiAdapter {
    public getProfile(): NodeApiProfile {
        return NodeApiProfile.RUST;
    }

    protected buildExploreDeployBody(
        term: string,
    ): ISimpleExploreDeployRequest {
        return { term };
    }

    public isDeployFinalized(deploy: IDeployInfo): boolean {
        return deploy.isFinalized === true;
    }

    public async getDeployStatus(deployHash: string): Promise<IDeployStatusResult> {
        try {
            const finalization = await this.clients.observer.getDeployFinalization(deployHash);
            if (finalization.state === "Failed" || finalization.state === "Expired") {
                throw new Error(`Deploy ${finalization.state}`);
            }
            if (finalization.state !== "Pending" && finalization.state !== "Finalized") {
                throw new Error("Unknown deploy finalization state");
            }
            const execution = await this.clients.observer.getDeployExecution(deployHash);
            if (execution.deployId !== deployHash) {
                throw new Error("Execution receipt deploy ID mismatch");
            }
            if (execution.status === "notRetained") {
                throw new Error("Deploy execution receipt is no longer retained");
            }
            if (execution.status === "rejected") {
                throw new Error("Deploy rejected by the node");
            }
            if (execution.status === "unknown" || execution.status === "pending") {
                return { status: DeployStatus.DEPLOYING };
            }
            if (execution.status === "ordered") {
                return { status: DeployStatus.INCLUDED_IN_BLOCK };
            }
            if (execution.status !== "executed" || !execution.blockHash || !execution.receipt) {
                throw new Error("Missing or unknown deploy execution receipt");
            }
            if (![
                "NotRun", "Completed", "UserFailure", "Exhausted", "Conflicted", "Overdrawn", "Voided",
            ].includes(execution.receipt.outcome)) {
                throw new Error("Unknown deploy execution outcome");
            }
            if (finalization.state !== "Finalized" ||
                execution.blockHash !== finalization.latest_block_hash) {
                return { status: DeployStatus.INCLUDED_IN_BLOCK };
            }
            if (execution.receipt.outcome !== "Completed") {
                throw new Error(`Deploy execution failed: ${execution.receipt.outcome}`);
            }
            return { status: DeployStatus.FINALIZED };
        } catch (error) {
            return {
                status: DeployStatus.CHECK_ERROR,
                errorMessage: getErrorMessage(error, UnknownErrorReason.NODE_API),
            };
        }
    }
}
