import blakejs from "blakejs";
import { Signature, verify } from "@noble/secp256k1";
import { Buffer } from "buffer";
import Wallet from "@domains/Wallet";
import BinaryWriter from "@domains/BinaryWriter";
import { DeployData } from "@domains/Deploy";
import { bigIntToBuffer } from "@utils/codec";
import { isUint256 } from "@utils/guards";

export interface SigningRequest {
    wallet: Wallet;
    data: any;
}

export interface SignedResult {
    // TODO(next-major): Type data as DeployData; narrowing it from any breaks
    // consumers that read fields outside DeployData or treat phloPrice as a number.
    data: any;
    deployer: string;
    signature: string;
    sigAlgorithm: string;
    /** Local verification metadata returned for canary deployments only. */
    deployDataProtoBase64?: string;
    deployId?: string;
}

const CANARY_SIGNED_FIELDS = new Set([
    "term", "timestamp", "phloPrice", "phloLimit", "validAfterBlockNumber",
    "shardId", "expiration_timestamp",
]);

const DEPLOY_TERM_FIELD: number = 2;
const DEPLOY_TIMESTAMP_FIELD: number = 3;
const DEPLOY_CLASSIC_PHLO_PRICE_FIELD: number = 7;
const DEPLOY_PHLO_LIMIT_FIELD: number = 8;
const DEPLOY_VALID_AFTER_BLOCK_NUMBER_FIELD: number = 10;
const DEPLOY_SHARD_ID_FIELD: number = 11;
const DEPLOY_EXPIRATION_FIELD: number = 13;
const DEPLOY_UINT256_PHLO_PRICE_FIELD: number = 15;

const writeDeployHeader = (
    writer: BinaryWriter,
    { term, timestamp }: DeployData,
): void => {
    writer.writeString(DEPLOY_TERM_FIELD, term);
    writer.writeInt64(DEPLOY_TIMESTAMP_FIELD, timestamp);
};

const writeDeployBody = (
    writer: BinaryWriter,
    { phloLimit, validAfterBlockNumber, shardId = "" }: DeployData,
): void => {
    writer.writeInt64(DEPLOY_PHLO_LIMIT_FIELD, phloLimit);
    writer.writeInt64(
        DEPLOY_VALID_AFTER_BLOCK_NUMBER_FIELD,
        validAfterBlockNumber,
    );
    writer.writeString(DEPLOY_SHARD_ID_FIELD, shardId);
};

export default class SignerService {
    public static readonly deployDataProtobufSerialize = (
        deployData: DeployData,
    ): Uint8Array => {
        const writer: BinaryWriter = new BinaryWriter();

        writeDeployHeader(writer, deployData);
        writer.writeInt64(
            DEPLOY_CLASSIC_PHLO_PRICE_FIELD,
            Number(deployData.phloPrice),
        );
        writeDeployBody(writer, deployData);

        return writer.getResultBuffer();
    };

    public static priceBytes(phloPrice: DeployData["phloPrice"]): Uint8Array {
        if (!isUint256(phloPrice)) {
            throw new RangeError(
                "Phlo price field must be an unsigned 256-bit integer",
            );
        }

        return bigIntToBuffer(BigInt(phloPrice));
    }

    public static readonly deployDataUint256ProtobufSerialize = (
        deployData: DeployData,
        authorization?: Pick<SignedResult, "deployer" | "signature" | "sigAlgorithm">,
    ): Uint8Array => {
        const writer = new BinaryWriter();
        if (authorization) {
            writer.writeBytes(1, Buffer.from(authorization.deployer, "hex"));
        }
        writeDeployHeader(writer, deployData);
        if (authorization) {
            writer.writeBytes(4, Buffer.from(authorization.signature, "hex"));
            writer.writeString(5, authorization.sigAlgorithm);
        }
        writeDeployBody(writer, deployData);
        writer.writeInt64(DEPLOY_EXPIRATION_FIELD, deployData.expiration_timestamp ?? 0);
        writer.writeBytes(
            DEPLOY_UINT256_PHLO_PRICE_FIELD,
            SignerService.priceBytes(deployData.phloPrice),
        );

        return writer.getResultBuffer();
    };

    public static finishDeploy(
        data: DeployData,
        publicKey: Uint8Array,
        signature: Uint8Array,
    ): Required<SignedResult> {
        if (Object.keys(data).some((field) => !CANARY_SIGNED_FIELDS.has(field))) {
            throw new Error("Unsupported canary deploy field");
        }

        const bytes = SignerService.deployDataUint256ProtobufSerialize(data);
        const hash = blakejs.blake2b(bytes, undefined, 32);
        if (publicKey.length !== 65 || publicKey[0] !== 4 ||
            Signature.fromDER(signature).hasHighS() || !verify(signature, hash, publicKey)) {
            throw new Error("Deploy signature does not verify for the reported data and key");
        }

        const authorization = {
            deployer: Buffer.from(publicKey).toString("hex"),
            signature: Buffer.from(signature).toString("hex"),
            sigAlgorithm: "secp256k1",
        };
        return {
            ...authorization,
            data: { ...data, phloPrice: String(data.phloPrice) },
            deployId: authorization.signature,
            deployDataProtoBase64: Buffer.from(
                SignerService.deployDataUint256ProtobufSerialize(data, authorization),
            ).toString("base64"),
        };
    }

    /** Verify local canary metadata and return only the fields accepted by /api/deploy. */
    public static canaryDeployRequest(deploy: SignedResult) {
        const verified = SignerService.finishDeploy(
            deploy.data,
            Buffer.from(deploy.deployer, "hex"),
            Buffer.from(deploy.signature, "hex"),
        );
        const { data, deployer, signature, sigAlgorithm } = verified;
        if (deploy.deployer !== deployer || deploy.signature !== signature ||
            deploy.sigAlgorithm !== sigAlgorithm || deploy.deployId !== signature ||
            deploy.deployDataProtoBase64 !== verified.deployDataProtoBase64) {
            throw new Error("Signed deploy bytes or identity do not match the request");
        }
        return { data, deployer, signature, sigAlgorithm };
    }
}
