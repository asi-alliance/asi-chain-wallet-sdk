import test from "node:test";
import assert from "node:assert/strict";
import { verify } from "@noble/secp256k1";
import blakejs from "blakejs";

import Account from "@domains/Account";
import { IApiClients } from "@domains/ApiClientManager";
import Bip44Path from "@domains/Bip44Path";
import BinaryWriter from "@domains/BinaryWriter";
import { DeployData } from "@domains/Deploy";
import NodeApiAdapter from "@domains/NodeApiAdapter";
import RustNodeApiAdapter from "@domains/NodeApiAdapter/Rust";
import CanaryNodeApiAdapter from "@domains/NodeApiAdapter/Rust/Canary";
import { ascii, hex, only, readProto } from "./offered-deploy-reader";
import ScalaNodeApiAdapter from "@domains/NodeApiAdapter/Scala";
import NetworkSession from "@domains/NetworkSession";
import NodeApiProvider from "@domains/NodeApiProvider";
import { IGetBlocksParams } from "@domains/ObserverClient";
import SecretsProvider from "@domains/SecretsProvider";
import Signer, { WalletTypes } from "@domains/Signer";
import BlockService from "@services/BlockService";
import DeployService from "@services/DeployService";
import KeysManager from "@services/KeysManager";
import MnemonicService from "@services/Mnemonic";
import SignerService, { SignedResult } from "@services/Signer";
import TransactionService, {
    TDeployDetails,
} from "@services/TransactionService";
import { createSigner } from "@fabrics/signer";
import { DEFAULT_PHLO_LIMIT, DEFAULT_PHLO_PRICE } from "@config/index";
import { encodeBase16 } from "@utils/index";
import { ASI_COIN_TYPE, MAX_UINT256 } from "@utils/constants";

const { blake2bHex } = blakejs;

const PASSWORD = "sign-deploy-password";
const TERM = "new lock in { lock!(42) }";
const LATEST_BLOCK_NUMBER = 100;
const HD_ACCOUNT_INDEX = 3;
const DEPLOY_HASH_LENGTH = 32;
const DEFAULT_SHARD_ID = "root";
const LARGE_FIELD_LENGTH = 1_000_000;
const LARGE_FIELD_HEADER_LENGTH = 4;
const LARGE_BYTES_FIELD_NUMBER = 15;
const LARGE_STRING_FIELD_NUMBER = 2;
const LARGE_FIELD_BYTE = 1;
const LARGE_FIELD_CHAR_CODE = 0x61;
const LARGE_BYTES_FIELD_HEADER_HEX = "7ac0843d";
const LARGE_STRING_FIELD_HEADER_HEX = "12c0843d";
const PREVIOUS_BLOCK_MINUS_ONE_HEX = "50ffffffffffffffffff01";
const CLASSIC_PREVIOUS_BLOCK = 99;
const GENESIS_PREVIOUS_BLOCK = -1;
const ZERO_BLOCK_NUMBERS: unknown[] = [0, "0"];
const OVERFLOW_PHLO_LIMIT = 2;
const PHLO_CHARGE_OVERFLOW_ERROR: RegExp = /charge exceeds uint256/;

const RUST_LATEST_BLOCK_PARAMS: IGetBlocksParams = {
    depth: 1,
    view: "summary",
};

interface ISigningContext {
    account: Account;
    signer: Signer;
}

interface IInvalidPayloadCase {
    name: string;
    details: TDeployDetails;
    error: RegExp;
}

interface IClassicSerializationCase {
    name: string;
    data: DeployData;
    protobufHex: string;
}

const CLASSIC_TERM = "new return in { return!(42) }";
const CLASSIC_TIMESTAMP = 1760000000123;

const CLASSIC_TERM_HEX =
    "121d6e65772072657475726e20696e207b2072657475726e2128343229207d";
const CLASSIC_TIMESTAMP_HEX = "18fb80b3c19c33";
const CLASSIC_ROOT_SHARD_HEX = "5a04726f6f74";

const CLASSIC_SERIALIZATION_CASES: IClassicSerializationCase[] = [
    {
        name: "minimal price and limit",
        data: {
            term: CLASSIC_TERM,
            timestamp: CLASSIC_TIMESTAMP,
            phloPrice: 1,
            phloLimit: 1,
            validAfterBlockNumber: CLASSIC_PREVIOUS_BLOCK,
            shardId: DEFAULT_SHARD_ID,
        },
        protobufHex: `${CLASSIC_TERM_HEX}${CLASSIC_TIMESTAMP_HEX}380140015063${CLASSIC_ROOT_SHARD_HEX}`,
    },
    {
        name: "multi byte price and limit",
        data: {
            term: CLASSIC_TERM,
            timestamp: CLASSIC_TIMESTAMP,
            phloPrice: 1000,
            phloLimit: 500000,
            validAfterBlockNumber: CLASSIC_PREVIOUS_BLOCK,
            shardId: DEFAULT_SHARD_ID,
        },
        protobufHex: `${CLASSIC_TERM_HEX}${CLASSIC_TIMESTAMP_HEX}38e80740a0c21e5063${CLASSIC_ROOT_SHARD_HEX}`,
    },
    {
        name: "genesis previous block",
        data: {
            term: CLASSIC_TERM,
            timestamp: CLASSIC_TIMESTAMP,
            phloPrice: 1,
            phloLimit: 1,
            validAfterBlockNumber: GENESIS_PREVIOUS_BLOCK,
            shardId: DEFAULT_SHARD_ID,
        },
        protobufHex: `${CLASSIC_TERM_HEX}${CLASSIC_TIMESTAMP_HEX}3801400150ffffffffffffffffff01${CLASSIC_ROOT_SHARD_HEX}`,
    },
];

class StubBlockService extends BlockService {
    public requests: number = 0;

    public async getLatestBlockNumber(): Promise<number> {
        this.requests += 1;

        return LATEST_BLOCK_NUMBER;
    }
}

class SpyDeployService extends DeployService {
    public readonly submitted: SignedResult[] = [];

    public async submitSignedDeploy(
        deploy: SignedResult,
    ): Promise<string | undefined> {
        this.submitted.push(deploy);

        return deploy.signature;
    }
}

const createPasswordProvider = (): SecretsProvider =>
    new SecretsProvider(() => ({ password: PASSWORD }));

const createRootHDPath = (): Bip44Path =>
    new Bip44Path({
        coinType: ASI_COIN_TYPE,
        account: 0,
        change: 0,
        index: 0,
    });

const createPrivateKeyContext = async (): Promise<ISigningContext> => {
    const { privateKey }: { privateKey: Uint8Array } =
        KeysManager.generateKeyPair();

    const signer: Signer = await createSigner({
        id: "pk-signer",
        type: WalletTypes.PRIVATE_KEY,
        secretProvider: new SecretsProvider(() => ({
            password: PASSWORD,
            secret: { privateKey },
        })),
    });

    const account: Account = await Account.create(
        { name: "pk-account" },
        new SecretsProvider(() => ({ privateKey })),
    );

    return { account, signer };
};

const createHDContext = async (index: number): Promise<ISigningContext> => {
    const seed: string = MnemonicService.generateMnemonic();

    const signer: Signer = await createSigner({
        id: "hd-signer",
        type: WalletTypes.HD,
        secretProvider: new SecretsProvider(() => ({
            password: PASSWORD,
            secret: { seed, rootHDPath: createRootHDPath().toString() },
        })),
    });

    const account: Account = await Account.create(
        { name: "hd-account", index },
        new SecretsProvider(() => ({ seed, rootHDPath: createRootHDPath() })),
    );

    return { account, signer };
};

const scalaApi: NodeApiAdapter = new ScalaNodeApiAdapter({} as IApiClients);
const rustApi: NodeApiAdapter = new RustNodeApiAdapter({} as IApiClients);

const createNodeApiProvider = (api: NodeApiAdapter, validatorShard = DEFAULT_SHARD_ID): NodeApiProvider =>
    ({
        getApi: () => api,
        getNetworkSession: () =>
            new NetworkSession({
                getValidatorApiStatus: async () => ({ shardId: validatorShard, minPhloPrice: 1 }),
            } as unknown as NodeApiAdapter),
    }) as unknown as NodeApiProvider;

const createTransactionService = (
    deployService: DeployService = new SpyDeployService(),
    validatorShard = DEFAULT_SHARD_ID,
): TransactionService =>
    new TransactionService(
        deployService,
        new StubBlockService(),
        createNodeApiProvider(scalaApi, validatorShard),
    );

const hashSignedData = (signed: SignedResult): string =>
    blake2bHex(
        SignerService.deployDataProtobufSerialize(signed.data),
        undefined,
        DEPLOY_HASH_LENGTH,
    );

test("canary signing clamps the genesis block and preserves the verified wire envelope", async () => {
    const { account, signer } = await createPrivateKeyContext();
    const api = new CanaryNodeApiAdapter({
        observer: { getBlocks: async () => [{ blockInfo: { blockNumber: "0" } }] },
    } as unknown as IApiClients);
    const provider = createNodeApiProvider(api);
    const signed = await new TransactionService(
        new SpyDeployService(),
        new BlockService(provider),
        provider,
    ).signDeploy({
        walletType: WalletTypes.PRIVATE_KEY,
        account,
        signer,
        term: TERM,
        phloPrice: "9007199254740993",
        passwordProvider: createPasswordProvider(),
    });

    assert.equal(signed.deployId, signed.signature);
    assert.equal(signed.data.validAfterBlockNumber, 0);
    assert.equal(signed.data.phloLimit, 765_000);
    assert.ok(signed.deployDataProtoBase64);
    const fields = readProto(Buffer.from(signed.deployDataProtoBase64, "base64"));
    assert.equal(hex(only(fields, 1).bytes!), signed.deployer);
    assert.equal(ascii(only(fields, 2).bytes!), TERM);
    assert.equal(hex(only(fields, 4).bytes!), signed.signature);
    assert.equal(only(fields, 8).varint, 765_000n);
    assert.equal(ascii(only(fields, 11).bytes!), DEFAULT_SHARD_ID);
    assert.equal(BigInt("0x" + hex(only(fields, 15).bytes!)), 9007199254740993n);
    assert.ok(!fields.some(({ field }) => [7, 10, 19, 20].includes(field)));
});

test("signDeploy signs exactly the deploy data it reports", async () => {
    console.log("\n=== SIGNATURE COVERS THE RETURNED DATA ===");

    const { account, signer }: ISigningContext =
        await createPrivateKeyContext();

    const signed: SignedResult = await createTransactionService().signDeploy({
        walletType: WalletTypes.PRIVATE_KEY,
        account,
        signer,
        term: TERM,
        passwordProvider: createPasswordProvider(),
    });

    const hash: string = hashSignedData(signed);

    console.log("    Deployer:", signed.deployer);
    console.log("    Deploy hash:", hash);

    assert.equal(signed.sigAlgorithm, "secp256k1");
    assert.equal(signed.deployer, encodeBase16(account.getPublicKey()));
    assert.equal(verify(signed.signature, hash, signed.deployer), true);
});

test("signDeploy fills the deploy defaults and pins the previous block", async () => {
    console.log("\n=== DEFAULTS ARE APPLIED ===");

    const { account, signer }: ISigningContext =
        await createPrivateKeyContext();

    const signed: SignedResult = await createTransactionService().signDeploy({
        walletType: WalletTypes.PRIVATE_KEY,
        account,
        signer,
        term: TERM,
        passwordProvider: createPasswordProvider(),
    });

    console.log("    Signed data:", JSON.stringify(signed.data));

    assert.equal(signed.data.term, TERM);
    assert.equal(signed.data.phloLimit, DEFAULT_PHLO_LIMIT);
    assert.equal(signed.data.phloPrice, DEFAULT_PHLO_PRICE);
    assert.equal(signed.data.shardId, DEFAULT_SHARD_ID);
    assert.equal(signed.data.validAfterBlockNumber, LATEST_BLOCK_NUMBER - 1);
    assert.equal(typeof signed.data.timestamp, "number");
});

test("signDeploy keeps the deploy settings passed by the caller", async () => {
    console.log("\n=== CALLER SETTINGS ARE KEPT ===");

    const { account, signer }: ISigningContext =
        await createPrivateKeyContext();

    const signed: SignedResult = await createTransactionService(undefined, "bridge").signDeploy({
        walletType: WalletTypes.PRIVATE_KEY,
        account,
        signer,
        term: TERM,
        phloLimit: 5_000_000_000,
        phloPrice: 2,
        shardId: "bridge",
        passwordProvider: createPasswordProvider(),
    });

    console.log("    Signed data:", JSON.stringify(signed.data));

    assert.equal(signed.data.phloLimit, 5_000_000_000);
    assert.equal(signed.data.phloPrice, 2);
    assert.equal(signed.data.shardId, "bridge");
    assert.equal(
        verify(signed.signature, hashSignedData(signed), signed.deployer),
        true,
    );
});

test("signDeploy signs with the key of the requested hd account index", async () => {
    console.log("\n=== HD INDEX IS RESOLVED INSIDE THE SDK ===");

    const { account, signer }: ISigningContext =
        await createHDContext(HD_ACCOUNT_INDEX);

    const signed: SignedResult = await createTransactionService().signDeploy({
        walletType: WalletTypes.HD,
        account,
        signer,
        term: TERM,
        passwordProvider: createPasswordProvider(),
    });

    console.log("    Account index:", account.getIndex());
    console.log("    Deployer:", signed.deployer);

    assert.equal(account.getIndex(), HD_ACCOUNT_INDEX);
    assert.equal(signed.deployer, encodeBase16(account.getPublicKey()));
    assert.equal(
        verify(signed.signature, hashSignedData(signed), signed.deployer),
        true,
    );
});

test("signDeploy never submits the deploy", async () => {
    console.log("\n=== SIGNING DOES NOT SUBMIT ===");

    const deployService: SpyDeployService = new SpyDeployService();
    const { account, signer }: ISigningContext =
        await createPrivateKeyContext();

    await createTransactionService(deployService).signDeploy({
        walletType: WalletTypes.PRIVATE_KEY,
        account,
        signer,
        term: TERM,
        passwordProvider: createPasswordProvider(),
    });

    console.log("    Submitted deploys:", deployService.submitted.length);

    assert.equal(deployService.submitted.length, 0);
});

test("scala adapter and the classic serializer keep the classic protobuf bytes", () => {
    console.log("\n=== SCALA CLASSIC SERIALIZATION ===");

    for (const { name, data, protobufHex } of CLASSIC_SERIALIZATION_CASES) {
        const adapterHex: string = encodeBase16(
            scalaApi.serializeDeployData(data),
        );
        const serializerHex: string = encodeBase16(
            SignerService.deployDataProtobufSerialize(data),
        );

        console.log("    Case:", name);
        console.log("    Protobuf:", adapterHex);

        assert.equal(adapterHex, protobufHex);
        assert.equal(serializerHex, protobufHex);
    }
});

test("binary writer writes byte and string fields of a million bytes", () => {
    console.log("\n=== LARGE PROTOBUF FIELDS ===");

    const writer: BinaryWriter = new BinaryWriter();

    writer.writeBytes(
        LARGE_BYTES_FIELD_NUMBER,
        new Uint8Array(LARGE_FIELD_LENGTH).fill(LARGE_FIELD_BYTE),
    );
    writer.writeString(
        LARGE_STRING_FIELD_NUMBER,
        String.fromCharCode(LARGE_FIELD_CHAR_CODE).repeat(LARGE_FIELD_LENGTH),
    );

    const bytes: Uint8Array = writer.getResultBuffer();
    const fieldLength: number = LARGE_FIELD_HEADER_LENGTH + LARGE_FIELD_LENGTH;

    const bytesField: Uint8Array = bytes.subarray(
        LARGE_FIELD_HEADER_LENGTH,
        fieldLength,
    );
    const stringField: Uint8Array = bytes.subarray(
        fieldLength + LARGE_FIELD_HEADER_LENGTH,
    );

    console.log("    Written bytes:", bytes.length);

    assert.equal(bytes.length, fieldLength * 2);
    assert.equal(
        encodeBase16(bytes.subarray(0, LARGE_FIELD_HEADER_LENGTH)),
        LARGE_BYTES_FIELD_HEADER_HEX,
    );
    assert.equal(
        encodeBase16(
            bytes.subarray(fieldLength, fieldLength + LARGE_FIELD_HEADER_LENGTH),
        ),
        LARGE_STRING_FIELD_HEADER_HEX,
    );
    assert.equal(
        bytesField.every((byte: number) => byte === LARGE_FIELD_BYTE),
        true,
    );
    assert.equal(
        stringField.every((byte: number) => byte === LARGE_FIELD_CHAR_CODE),
        true,
    );
});

test("signDeploy rejects an invalid payload", async () => {
    console.log("\n=== INVALID PAYLOADS ARE REJECTED ===");

    const cases: IInvalidPayloadCase[] = [
        {
            name: "blank term",
            details: { term: "   " },
            error: /Deploy term must not be empty/,
        },
        {
            name: "zero phlo limit",
            details: { term: TERM, phloLimit: 0 },
            error: /Phlo limit must be a positive safe integer/,
        },
        {
            name: "fractional phlo limit",
            details: { term: TERM, phloLimit: 1.5 },
            error: /Phlo limit must be a positive safe integer/,
        },
        {
            name: "phlo price that is not a number",
            details: { term: TERM, phloPrice: Number.NaN },
            error: /Phlo price must be a positive integer/,
        },
        {
            name: "phlo price above the classic range",
            details: { term: TERM, phloPrice: 1n << 60n },
            error: /Phlo price must be a positive integer not greater than 9007199254740991/,
        },
        {
            name: "blank shard id",
            details: { term: TERM, shardId: " " },
            error: /Shard id must not be empty/,
        },
    ];

    const deployService: SpyDeployService = new SpyDeployService();
    const transactionService: TransactionService =
        createTransactionService(deployService);
    const { account, signer }: ISigningContext =
        await createPrivateKeyContext();

    for (const { name, details, error } of cases) {
        console.log("    Rejecting:", name);

        await assert.rejects(
            transactionService.signDeploy({
                walletType: WalletTypes.PRIVATE_KEY,
                account,
                signer,
                ...details,
                passwordProvider: createPasswordProvider(),
            }),
            error,
        );
    }

    assert.equal(deployService.submitted.length, 0);
});

test("signDeploy at rust block height zero signs the previous block -1 as ten protobuf bytes", async () => {
    console.log("\n=== RUST BLOCK HEIGHT ZERO ===");

    const { account, signer }: ISigningContext =
        await createPrivateKeyContext();

    for (const blockNumber of ZERO_BLOCK_NUMBERS) {
        const calls: (IGetBlocksParams | undefined)[] = [];

        const api: NodeApiAdapter = new RustNodeApiAdapter({
            observer: {
                getBlocks: async (params?: IGetBlocksParams) => {
                    calls.push(params);

                    return [{ blockInfo: { blockNumber } }];
                },
            },
        } as unknown as IApiClients);
        const nodeApiProvider: NodeApiProvider = createNodeApiProvider(api);

        const signed: SignedResult = await new TransactionService(
            new SpyDeployService(),
            new BlockService(nodeApiProvider),
            nodeApiProvider,
        ).signDeploy({
            walletType: WalletTypes.PRIVATE_KEY,
            account,
            signer,
            term: TERM,
            passwordProvider: createPasswordProvider(),
        });

        const bytes: Uint8Array = api.serializeDeployData(signed.data);
        const hash: string = blake2bHex(bytes, undefined, DEPLOY_HASH_LENGTH);

        console.log("    Blocks request params:", JSON.stringify(calls[0]));
        console.log("    Block number:", JSON.stringify(blockNumber));
        console.log(
            "    Previous block:",
            signed.data.validAfterBlockNumber,
        );

        assert.deepEqual(calls, [RUST_LATEST_BLOCK_PARAMS]);
        assert.equal(signed.data.validAfterBlockNumber, GENESIS_PREVIOUS_BLOCK);
        assert.equal(
            encodeBase16(bytes).includes(PREVIOUS_BLOCK_MINUS_ONE_HEX),
            true,
        );
        assert.equal(verify(signed.signature, hash, signed.deployer), true);
    }
});

test("signDeploy rejects a phlo charge above uint256 before requesting the block height", async () => {
    console.log("\n=== PHLO CHARGE OVERFLOW BEFORE THE BLOCK REQUEST ===");

    const blockService: StubBlockService = new StubBlockService();
    const transactionService: TransactionService = new TransactionService(
        new SpyDeployService(),
        blockService,
        createNodeApiProvider(rustApi),
    );
    const { account, signer }: ISigningContext =
        await createPrivateKeyContext();

    await assert.rejects(
        transactionService.signDeploy({
            walletType: WalletTypes.PRIVATE_KEY,
            account,
            signer,
            term: TERM,
            phloLimit: OVERFLOW_PHLO_LIMIT,
            phloPrice: MAX_UINT256,
            passwordProvider: createPasswordProvider(),
        }),
        PHLO_CHARGE_OVERFLOW_ERROR,
    );

    console.log("    Block height requests:", blockService.requests);

    assert.equal(blockService.requests, 0);
});
