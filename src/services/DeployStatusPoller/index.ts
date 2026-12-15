import RustNodeApiAdapter from "@domains/NodeApiAdapter/Rust";
import ApiWorker from "@domains/ApiWorker";
import { DeployStatus, IDeployStatusResult } from "@domains/Deploy";
import {
    ApiRequestError,
    ApiSource,
    DeployTimeoutError,
    DeployVerdictError,
    UnknownErrorReason,
} from "@domains/CustomError";
import {
    getErrorMessage,
    isDeployVerdictStatus,
    isErrorWithMessage,
    runProtected,
    setLongTimeout,
    TCancelTimer,
} from "@utils/index";
import { startRustPolling } from "./rustPoll";

export interface IDeployConfirmedResult {
    deployId: string;
    blockHash?: string;
}

export interface IDeployWatchCallbacks {
    onConfirmed?: (result: IDeployConfirmedResult) => void;
    onError?: (error: Error) => void;
    onStatus?: (status: IDeployStatusResult, deployId: string) => void;
    onVerdict?: (error: DeployVerdictError) => void;
}

export interface IDeployWatchOptions {
    /** Operation creation time in milliseconds, used only for the Rust cadence. */
    startedAtMs?: number;
    intervalMs?: number;
    timeoutMs?: number;
}

export interface IDeployWatchHandle {
    cancel: () => void;
    done: Promise<IDeployConfirmedResult>;
}

const DEFAULT_INTERVAL_IN_MILLISECOND: number = 5000;
const DEFAULT_TIMEOUT_IN_MILLISECONDS: number = 180000;

export default class DeployStatusPoller extends ApiWorker {
    public watch(
        deployId: string,
        callbacks: IDeployWatchCallbacks = {},
        {
            startedAtMs,
            intervalMs,
            timeoutMs = DEFAULT_TIMEOUT_IN_MILLISECONDS,
        }: IDeployWatchOptions = {},
    ): IDeployWatchHandle {
        let checking: boolean = false;
        let finished: boolean = false;
        let cancelPoll: TCancelTimer;
        let cancelTimeout: TCancelTimer;
        let resolveDone!: (result: IDeployConfirmedResult) => void;
        let rejectDone!: (error: Error) => void;

        const done = new Promise<IDeployConfirmedResult>((resolve, reject) => {
            resolveDone = resolve;
            rejectDone = reject;
        });

        const notify = (callback: () => void): void =>
            runProtected(callback, (error: unknown) =>
                console.error(
                    `DeployStatusPoller: watch callback failed for the deploy ${deployId}:`,
                    error,
                ),
            );

        const stop = (): void => {
            if (finished) {
                return;
            }

            finished = true;
            cancelPoll();
            cancelTimeout();
        };

        const succeed = (result: IDeployConfirmedResult): void => {
            if (finished) {
                return;
            }

            stop();

            notify(() => callbacks.onConfirmed?.(result));

            resolveDone(result);
        };

        const fail = (error: Error, notifyCause?: () => void): void => {
            if (finished) {
                return;
            }

            stop();

            notify(() => notifyCause?.());
            notify(() => callbacks.onError?.(error));

            rejectDone(error);
        };

        const api = this.getApi();
        const started = Date.now();
        const deadline =
            api instanceof RustNodeApiAdapter ? started + timeoutMs : Infinity;
        const active = (): boolean => !finished && Date.now() < deadline;

        const report = (status: IDeployStatusResult): void => {
            if (!active()) return;

            notify(() => callbacks.onStatus?.(status, deployId));

            if (status.status === DeployStatus.FINALIZED) {
                succeed({ deployId });
            } else if (isDeployVerdictStatus(status.status)) {
                const verdict = new DeployVerdictError(
                    deployId,
                    status.status,
                    "detail" in status ? status.detail : undefined,
                );

                fail(verdict, () => callbacks.onVerdict?.(verdict));
            }
        };

        const onRequestError = (error: unknown): void => {
            fail(
                isErrorWithMessage(error)
                    ? error
                    : new ApiRequestError(
                          ApiSource.NODE,
                          `DeployStatusPoller.watch of the deploy ${deployId}`,
                          getErrorMessage(error, UnknownErrorReason.NODE_API),
                      ),
            );
        };

        const tick = async (): Promise<void> => {
            if (checking || finished) return;
            checking = true;
            try {
                report(await api.getDeployStatus(deployId));
            } catch (error) {
                onRequestError(error);
            } finally {
                checking = false;
            }
        };

        cancelTimeout = setLongTimeout(
            () => fail(new DeployTimeoutError(deployId, timeoutMs)),
            timeoutMs,
        );

        if (api instanceof RustNodeApiAdapter) {
            cancelPoll = startRustPolling(
                api,
                deployId,
                active,
                report,
                onRequestError,
                { intervalMs, startedAtMs: startedAtMs ?? started, deadline },
            );
        } else {
            const timer = setInterval(
                tick,
                intervalMs ?? DEFAULT_INTERVAL_IN_MILLISECOND,
            );
            cancelPoll = () => clearInterval(timer);
            void tick();
        }

        void done.catch(() => undefined);

        return { cancel: stop, done };
    }

    public waitFor(
        deployId: string,
        options?: IDeployWatchOptions,
    ): Promise<IDeployConfirmedResult> {
        return this.watch(deployId, {}, options).done;
    }
}
