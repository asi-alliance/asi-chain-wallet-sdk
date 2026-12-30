import { watchRustDeploy } from "@services/DeployMonitorRegistry";
import ApiWorker from "@domains/ApiWorker";
import type { IDeployStatusResult } from "@domains/Deploy";
import type { DeployVerdictError } from "@domains/CustomError";
import type { NetworkId } from "@domains/Network";
import { DeployStatusSource, getPollingIntervals } from "@services/DeployPollingScheduler";

export { DeployWatchCancelledError, validateInitialIntervalMs } from "@services/DeployMonitorRegistry";
export type { DeployStatusSource } from "@services/DeployPollingScheduler";

export interface IDeployConfirmedResult {
    deployId: string;
    blockHash?: string;
}

export interface IDeployMonitorSnapshot {
    readonly deployId: string;
    readonly networkId: NetworkId;
    readonly result: Readonly<IDeployStatusResult>;
    readonly source: DeployStatusSource | null;
    readonly blockHash?: string;
}

export interface IDeployWatchCallbacks {
    /** Current Rust monitor snapshot, then updates when its contents change. */
    onSnapshot?: (snapshot: IDeployMonitorSnapshot) => void;
    onConfirmed?: (result: IDeployConfirmedResult) => void;
    onError?: (error: Error) => void;
    onStatus?: (status: IDeployStatusResult, deployId: string) => void;
    onVerdict?: (error: DeployVerdictError) => void;
}

export interface IDeployWatchOptions {
    /** Operation creation time in milliseconds, used for adaptive polling. */
    startedAtMs?: number;
    /** Positive finite delay before the second tick. Enables adaptive polling and overrides intervalMs. */
    initialIntervalMs?: number;
    /** @deprecated Use initialIntervalMs for adaptive polling. Defaults to a fixed 5 s. */
    intervalMs?: number;
    timeoutMs?: number;
}

export interface IClientDeployWatchOptions extends IDeployWatchOptions {
    /** Monitor a specific network even if it is no longer selected. */
    networkId?: NetworkId;
}

export interface IDeployWatchHandle {
    cancel: () => void;
    done: Promise<IDeployConfirmedResult>;
}

export default class DeployStatusPoller extends ApiWorker {
    public static getInitialIntervalMs(startedAtMs: number): number {
        return getPollingIntervals(Date.now() - startedAtMs)[0];
    }

    public watch(
        deployId: string,
        callbacks: IDeployWatchCallbacks = {},
        options: IDeployWatchOptions = {},
    ): IDeployWatchHandle {
        return watchRustDeploy(this.networkContext, deployId, callbacks, options, {
            standalone: true,
        });
    }

    public waitFor(
        deployId: string,
        options?: IDeployWatchOptions,
    ): Promise<IDeployConfirmedResult> {
        return this.watch(deployId, {}, options).done;
    }
}
