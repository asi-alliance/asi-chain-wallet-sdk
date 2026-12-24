import http from "node:http";
import { AddressInfo } from "node:net";

import { DeployAdmissionCode, DeployVerdictStatus } from "@domains/Deploy";
import { INetworkConfig, NetworkName, TNetworksConfig } from "@domains/Network";
import { NodeApiProfile } from "@domains/NodeApiProfile";
import { SignedResult } from "@services/Signer";

export const FAKE_NETWORK: NetworkName = "FakeTestnet";

const LATEST_BLOCK_NUMBER: number = 100;

const LATEST_BLOCK_PATH: string = "/api/blocks/1";
const URL_QUERY_SEPARATOR: string = "?";

export type TSubmitOutcome =
    | { kind: "accepted" }
    | {
          kind: "admission";
          code: DeployAdmissionCode | "validator_not_bonded";
      }
    | {
          kind: "queueFull";
          retryAfterSecs: number;
          message: string;
          cause?: string;
      }
    | { kind: "duplicate" }
    | { kind: "refused"; status: number }
    | { kind: "unavailable"; status: number }
    | { kind: "dropped" };

export interface IHeldStep {
    reached: Promise<void>;
    wait: () => Promise<void>;
    release: () => void;
}

export const createHeldStep = (): IHeldStep => {
    let markReached!: () => void;
    let release!: () => void;

    const reached: Promise<void> = new Promise<void>((resolve) => {
        markReached = resolve;
    });

    const gate: Promise<void> = new Promise<void>((resolve) => {
        release = resolve;
    });

    return {
        reached,
        wait: async () => {
            markReached();
            await gate;
        },
        release,
    };
};

export interface IFinalizationStatus {
    state: "Pending" | "Finalized" | DeployVerdictStatus;
    queue_state?: string;
    detail?: string | null;
}

export interface IFakeNode {
    networksConfig: TNetworksConfig;
    setBalance: (amount: bigint) => void;
    setSubmitOutcome: (outcome: TSubmitOutcome) => void;
    setFinalizationStatus: (status: IFinalizationStatus) => void;
    onBeforeSubmitResponse: (listener: () => Promise<void>) => void;
    holdSubmitResponse: () => IHeldStep;
    getSubmittedDeploys: () => SignedResult[];
    getDeployStatusReadCount: () => number;
    close: () => Promise<void>;
}

export const isLatestBlockRequest = (url: string): boolean =>
    url.split(URL_QUERY_SEPARATOR)[0] === LATEST_BLOCK_PATH;

export const readBody = async (
    request: http.IncomingMessage,
): Promise<string> => {
    const chunks: Buffer[] = [];

    for await (const chunk of request) {
        chunks.push(chunk as Buffer);
    }

    return Buffer.concat(chunks).toString("utf8");
};

export const sendJson = (
    response: http.ServerResponse,
    payload: unknown,
): void => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(payload));
};

interface IFakeNodeOptions {
    status?: unknown;
    getDeploy?: (deployId: string) => unknown;
    onDataAtName?: (body: unknown, response: http.ServerResponse) => void | Promise<void>;
}

export const startFakeNode = async (options: IFakeNodeOptions = {}): Promise<IFakeNode> => {
    let balance: bigint = 0n;
    let submitOutcome: TSubmitOutcome = { kind: "accepted" };
    let finalizationStatus: IFinalizationStatus = { state: "Pending" };
    let beforeSubmitResponse: (() => Promise<void>) | null = null;

    const submittedDeploys: SignedResult[] = [];
    let deployStatusReads = 0;

    const respondToSubmit = async (
        request: http.IncomingMessage,
        response: http.ServerResponse,
    ): Promise<void> => {
        const body: string = await readBody(request);
        const deploy: SignedResult = JSON.parse(body) as SignedResult;

        submittedDeploys.push(deploy);

        if (beforeSubmitResponse) {
            await beforeSubmitResponse();
        }

        if (submitOutcome.kind === "dropped") {
            request.socket.destroy();

            return;
        }

        if (submitOutcome.kind === "accepted") {
            response.writeHead(200, { "content-type": "text/plain" });
            response.end(`Success! DeployId is: ${deploy.signature}`);

            return;
        }

        if (submitOutcome.kind === "queueFull") {
            response.writeHead(503, {
                "content-type": "application/json",
                "retry-after": String(submitOutcome.retryAfterSecs),
            });
            response.end(
                JSON.stringify({
                    error: "deploy_queue_full",
                    message: submitOutcome.message,
                    cause: submitOutcome.cause,
                }),
            );

            return;
        }

        if (submitOutcome.kind === "duplicate") {
            response.writeHead(409, { "content-type": "application/json" });
            response.end(
                JSON.stringify({
                    error: "duplicate_deploy",
                    message: `Deploy already known: ${deploy.signature}`,
                }),
            );

            return;
        }

        if (submitOutcome.kind === "admission") {
            response.writeHead(503, { "content-type": "application/json" });
            response.end(
                JSON.stringify({
                    error: submitOutcome.code,
                    message: "deploy not accepted",
                }),
            );

            return;
        }

        response.writeHead(submitOutcome.status, {
            "content-type": "text/plain",
        });
        response.end("Error: the node did not accept the deploy");
    };

    const handle = async (
        request: http.IncomingMessage,
        response: http.ServerResponse,
    ): Promise<void> => {
        const url: string = request.url ?? "";
        if (url === "/api/status") {
            sendJson(response, options.status ?? { shardId: "root", minPhloPrice: 1 });
            return;
        }

        if (url.startsWith("/api/deploy-finalization-status/")) {
            deployStatusReads++;
            sendJson(response, {
                rejection_count: 0,
                latest_block_hash: null,
                ...finalizationStatus,
            });

            return;
        }

        if (url.startsWith("/api/deploy/")) {
            deployStatusReads++;
            if (options.getDeploy) {
                sendJson(response, await options.getDeploy(url.slice("/api/deploy/".length)));
                return;
            }
            response.writeHead(404, { "content-type": "application/json" });
            response.end(
                JSON.stringify({
                    error: "deploy_not_found",
                    message: "No deploy with this ID found in any finalized block",
                }),
            );

            return;
        }

        if (isLatestBlockRequest(url)) {
            sendJson(response, [
                { blockInfo: { blockNumber: String(LATEST_BLOCK_NUMBER) } },
            ]);

            return;
        }

        if (url.startsWith("/api/explore-deploy")) {
            await readBody(request);

            sendJson(response, {
                expr: [balance > BigInt(Number.MAX_SAFE_INTEGER)
                    ? { ExprBigInt: { data: balance.toString() } }
                    : { ExprInt: { data: Number(balance) } }],
            });

            return;
        }

        if (url === "/api/data-at-name-by-block-hash" && options.onDataAtName) {
            await options.onDataAtName(JSON.parse(await readBody(request)), response);
            return;
        }

        if (url.startsWith("/api/deploy")) {
            await respondToSubmit(request, response);

            return;
        }

        response.writeHead(404, { "content-type": "text/plain" });
        response.end("Not found");
    };

    const server: http.Server = http.createServer(
        (request: http.IncomingMessage, response: http.ServerResponse) => {
            void handle(request, response).catch(() => {
                if (!response.headersSent) {
                    response.writeHead(500);
                    response.end();
                }
            });
        },
    );

    await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
    });

    const { port } = server.address() as AddressInfo;
    const baseUrl: string = `http://127.0.0.1:${port}`;

    const config: INetworkConfig = {
        ValidatorURL: baseUrl,
        ReadOnlyURL: baseUrl,
        IndexerURL: `${baseUrl}/v1/graphql`,
        nodeApiProfile: NodeApiProfile.RUST,
    };

    return {
        networksConfig: { [FAKE_NETWORK]: config },
        setBalance: (amount: bigint) => {
            balance = amount;
        },
        setSubmitOutcome: (outcome: TSubmitOutcome) => {
            submitOutcome = outcome;
        },
        setFinalizationStatus: (status: IFinalizationStatus) => {
            finalizationStatus = status;
        },
        onBeforeSubmitResponse: (listener: () => Promise<void>) => {
            beforeSubmitResponse = listener;
        },
        holdSubmitResponse: () => {
            const step: IHeldStep = createHeldStep();

            beforeSubmitResponse = step.wait;

            return step;
        },
        getSubmittedDeploys: () => submittedDeploys,
        getDeployStatusReadCount: () => deployStatusReads,
        close: () =>
            new Promise<void>((resolve) => {
                server.closeAllConnections();
                server.close(() => resolve());
            }),
    };
};
