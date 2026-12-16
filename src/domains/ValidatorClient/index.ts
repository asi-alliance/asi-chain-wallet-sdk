import BaseHttpClient from "@domains/BaseHttpClient";
import { DEPLOY_VERDICT_REQUEST_TIMEOUT } from "@config/index";

export default class ValidatorClient extends BaseHttpClient {
    public submitDeploy(deploy: any) {
        return this.post("/api/deploy", deploy);
    }

    public submitExploratoryDeploy(body: unknown): Promise<any> {
        return this.post("/api/explore-deploy", body);
    }

    // TODO: only the Rust node serves this endpoint; it becomes common to
    // every network once Dev and DevNet both run the Rust node.
    public getDeployFinalizationStatus(
        deploySignature: string,
        signal?: AbortSignal,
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
        );
    }

    public getStatus() {
        return this.get("/status");
    }

    public getApiStatus(): Promise<unknown> {
        return this.get("/api/status");
    }
}
