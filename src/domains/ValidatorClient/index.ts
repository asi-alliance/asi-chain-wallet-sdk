import BaseHttpClient from "@domains/BaseHttpClient";
import SignerService, { SignedResult } from "@services/Signer";
import { Buffer } from "buffer";

export default class ValidatorClient extends BaseHttpClient {
    public submitDeploy(deploy: SignedResult) {
        const verified = SignerService.finishDeploy(
            deploy.data,
            Buffer.from(deploy.deployer, "hex"),
            Buffer.from(deploy.signature, "hex"),
        );
        if (deploy.sigAlgorithm !== verified.sigAlgorithm ||
            deploy.deployId !== verified.deployId ||
            deploy.deployDataProtoBase64 !== verified.deployDataProtoBase64) {
            throw new Error("Signed deploy bytes or identity do not match the request");
        }
        return this.post("/api/deploy", {
            data: verified.data,
            deployer: verified.deployer,
            signature: verified.signature,
            sigAlgorithm: verified.sigAlgorithm,
        });
    }

    public submitExploratoryDeploy(body: unknown): Promise<any> {
        return this.post("/api/explore-deploy", body);
    }

    public getStatus() {
        return this.get("/status");
    }
}
