import blakejs from "blakejs";
import { Signature, verify } from "@noble/secp256k1";
import { Buffer } from "buffer";
import Wallet from "@domains/Wallet";
import BinaryWriter from "@domains/BinaryWriter";
import { DeployData } from "@domains/Deploy";

export interface SigningRequest {
    wallet: Wallet;
    data: any;
}

export interface SignedResult {
    data: any;
    deployer: string;
    signature: string;
    sigAlgorithm: string;
    deployDataProtoBase64: string;
    deployId: string;
}

export default class SignerService {
    public static priceBytes(value: number | string): Uint8Array {
        if (
            (typeof value === "number" && !Number.isSafeInteger(value)) ||
            !/^(0|[1-9][0-9]*)$/.test(String(value))
        ) {
            throw new Error("Phlo price must be an exact unsigned integer");
        }
        let amount = BigInt(value);
        if (amount < 0n || amount >= 1n << 256n) {
            throw new Error("Phlo price exceeds uint256");
        }
        const bytes = new Uint8Array(32);
        for (let index = 31; index >= 0; index -= 1) {
            bytes[index] = Number(amount & 255n);
            amount >>= 8n;
        }
        return bytes;
    }

    public static readonly deployDataProtobufSerialize = (
        deployData: DeployData,
        authorization?: Pick<SignedResult, "deployer" | "signature" | "sigAlgorithm">,
    ): Uint8Array => {
        const {
            term,
            timestamp,
            phloPrice,
            phloLimit,
            validAfterBlockNumber,
            shardId = "",
            expiration_timestamp,
        } = deployData;

        const writer = new BinaryWriter();

        if (authorization) {
            writer.writeBytes(1, Buffer.from(authorization.deployer, "hex"));
        }
        writer.writeString(2, term);
        writer.writeInt64(3, timestamp);
        if (authorization) {
            writer.writeBytes(4, Buffer.from(authorization.signature, "hex"));
            writer.writeString(5, authorization.sigAlgorithm);
        }
        writer.writeInt64(8, phloLimit);
        writer.writeInt64(10, validAfterBlockNumber);
        writer.writeString(11, shardId);
        writer.writeInt64(13, expiration_timestamp ?? 0);
        writer.writeBytes(15, SignerService.priceBytes(phloPrice));

        return writer.getResultBuffer();
    };

    public static finishDeploy(
        data: DeployData,
        publicKey: Uint8Array,
        signature: Uint8Array,
    ): SignedResult {
        const result = {
            data: { ...data, phloPrice: String(data.phloPrice) },
            deployer: Buffer.from(publicKey).toString("hex"),
            signature: Buffer.from(signature).toString("hex"),
            sigAlgorithm: "secp256k1",
            deployDataProtoBase64: "",
            deployId: Buffer.from(signature).toString("hex"),
        };
        const hash = blakejs.blake2b(
            SignerService.deployDataProtobufSerialize(result.data),
            undefined,
            32,
        );
        if (publicKey.length !== 65 || publicKey[0] !== 4 ||
            Signature.fromDER(signature).hasHighS() || !verify(signature, hash, publicKey)) {
            throw new Error("Deploy signature does not verify for the reported data and key");
        }
        result.deployDataProtoBase64 = Buffer.from(
            SignerService.deployDataProtobufSerialize(result.data, result),
        ).toString("base64");
        return result;
    }
}
