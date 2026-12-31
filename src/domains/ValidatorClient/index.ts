import type { IReadOptions } from "@services/ReadRateLimiter";
import BaseHttpClient from "@domains/BaseHttpClient";
import SignerService from "@services/Signer";
import HttpResponseParser from "@services/HttpResponseParser";
import { DEPLOY_VERDICT_REQUEST_TIMEOUT } from "@config/index";

export default class ValidatorClient extends BaseHttpClient {
    public submitDeploy(deploy: any) {
        const request = deploy?.deployId !== undefined || deploy?.deployDataProtoBase64 !== undefined
            ? SignerService.canaryDeployRequest(deploy)
            : deploy;
        return this.post("/api/deploy", request);
    }

    public submitExploratoryDeploy(
        body: unknown,
        options?: IReadOptions,
    ): Promise<any> {
        return this.postRead("/api/explore-deploy", body, options, {
            transformResponse: [
                HttpResponseParser.parseExploratoryDeployResponse,
            ],
        });
    }

    // TODO: only the Rust node serves this endpoint; it becomes common to
    // every network once Dev and DevNet both run the Rust node.
    public getDeployFinalizationStatus(
        deploySignature: string,
        signal?: AbortSignal,
        options?: IReadOptions,
    ): Promise<unknown> {
        return this.get(
            `/api/deploy-finalization-status/${encodeURIComponent(deploySignature)}`,
            {
                signal,
                timeout: Math.min(
                    this.client.defaults.timeout ||
                        DEPLOY_VERDICT_REQUEST_TIMEOUT,
                    DEPLOY_VERDICT_REQUEST_TIMEOUT,
                ),
            },
            options,
        );
    }

    public getStatus() {
        return this.get("/status");
    }

    public getApiStatus(): Promise<unknown> {
        return this.get("/api/status");
    }
}
