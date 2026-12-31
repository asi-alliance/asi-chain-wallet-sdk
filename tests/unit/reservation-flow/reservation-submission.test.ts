import { ReadRateLimitError } from "@services/ReadRateLimiter";
import test from "node:test";
import assert from "node:assert/strict";

import Client from "@domains/Client";
import Wallet from "@domains/Wallet";
import Account from "@domains/Account";
import StorageManager from "@services/StorageManager";
import { IReservedOperationResult } from "@domains/ReservationAdapter";
import { ITransactionReservation } from "@domains/Transaction";
import {
    DeployAdmissionCode,
    DeployStatus,
    DeployVerdictStatus,
    IDeployStatusResult,
} from "@domains/Deploy";
import { ITransactionReservationsStorageRecord } from "@domains/TransactionReservationsStorageRepository";
import {
    ApiRequestError,
    BalanceUnavailableError,
    CustomErrorCode,
    DeploySubmissionRejectedError,
    DeploySubmissionUnknownError,
    DeployAdmissionRefusedError,
    DeployQueueRefusedError,
    DeployRefusedError,
    DeployVerdictError,
    DomainClosedError,
    WalletAction,
    WalletActionInProgressError,
} from "@domains/CustomError";
import {
    DEFAULT_PHLO_LIMIT,
    DEFAULT_PHLO_PRICE,
    DEPLOY_PENDING_EXPIRATION_TIME,
    SUBMISSION_SETTLE_TIMEOUT_MS,
} from "@config/index";
import { SignedResult } from "@services/Signer";
import { isDeployVerdictStatus, isRejectedByServer } from "@utils/index";
import {
    createHeldStep,
    FAKE_NETWORK,
    IFakeNode,
    IFinalizationStatus,
    IHeldStep,
    startFakeNode,
} from "./fakeNode";

const PRIVATE_KEY_HEX =
    "7e4c2412f4694ea426d7f7adbfdfdec46fb0396b491d530a740cfa4761851d35";

const PASSWORD = "12345678";

const STORAGE_OPTIONS = { nodeStorageDir: ".tmp/reservation-submission" };

const BALANCE: bigint = 1_000_000_000n;
const TRANSFER_AMOUNT: bigint = 100_000_000n;
const MAX_PHLO_CHARGE: bigint =
    BigInt(DEFAULT_PHLO_LIMIT) * BigInt(DEFAULT_PHLO_PRICE);
const RESERVED: bigint = TRANSFER_AMOUNT + MAX_PHLO_CHARGE;

const RESTORE_GRACE_MS = 500;
const SETTLE_WAIT_LIMIT_MS = 15_000;
const STORAGE_RELEASE_WAIT_LIMIT_MS = 15_000;
const STORAGE_POLL_INTERVAL_MS = 10;

const QUEUE_RETRY_AFTER_SECS = 9;
const QUEUE_RETRY_AFTER_MS = 9_000;
const QUEUE_FULL_MESSAGE =
    "deploy queue is full: the shard's finality is holding the validator back, so ...";

const ADMISSION_CODES: DeployAdmissionCode[] = [
    "deploy_pool_busy",
    "deploy_admission_busy",
];

interface IVerdictCase {
    state: DeployVerdictStatus;
    detail: string | undefined;
}

const VERDICT_CASES: IVerdictCase[] = [
    { state: DeployStatus.REJECTED, detail: "rholang_bad_term: syntax error" },
    { state: DeployStatus.EXPIRED, detail: undefined },
];

const HOLDING_VALIDATOR_STATES: IFinalizationStatus["state"][] = [
    "Pending",
    DeployStatus.FAILED,
];

const privateKey: Uint8Array = Uint8Array.from(
    Buffer.from(PRIVATE_KEY_HEX, "hex"),
);

interface IFundedWallet {
    client: Client;
    walletId: string;
    accountId: string;
    signerId: string;
    transfer: () => Promise<IReservedOperationResult>;
}

let fakeNode: IFakeNode;

const createFundedWallet = async (includeCanary = false): Promise<IFundedWallet> => {
    const client: Client = await Client.create({
        networksConfig: includeCanary ? {
            ...fakeNode.networksConfig,
            Canary: { ...fakeNode.networksConfig[FAKE_NETWORK], rustCanary: true },
        } : fakeNode.networksConfig,
        readRateLimitKey: (url) => url.origin,
        defaultNetwork: FAKE_NETWORK,
        storageOptions: STORAGE_OPTIONS,
    });

    const wallet: Wallet = await client.createPrivateKeyWallet(
        { privateKey, accountName: "Funded account" },
        PASSWORD,
    );

    const account: Account = wallet.getAccounts()[0];
    const walletId: string = wallet.getId();
    const accountId: string = account.getId();

    await client.unlockWallet(walletId, PASSWORD);

    return {
        client,
        walletId,
        accountId,
        signerId: wallet.getSigner().getId(),
        transfer: () =>
            client.transfer({
                walletId,
                accountId,
                to: account.getAddress(),
                amount: TRANSFER_AMOUNT,
            }),
    };
};

const readStoredReservations = async (
    signerId: string,
): Promise<ITransactionReservationsStorageRecord[]> =>
    StorageManager.getTransactionReservationsBySignerId(signerId);

const captureError = async (operation: () => Promise<unknown>) => {
    try {
        await operation();
    } catch (error: unknown) {
        return error;
    }

    return null;
};

const originalSaveReservation = StorageManager.saveTransactionReservation;

const holdReservationSave = (): IHeldStep => {
    const step: IHeldStep = createHeldStep();

    StorageManager.saveTransactionReservation = async (
        ...args: Parameters<typeof originalSaveReservation>
    ) => {
        await step.wait();

        return originalSaveReservation(...args);
    };

    return step;
};

const nextTurn = (): Promise<void> =>
    new Promise<void>((resolve) => setImmediate(resolve));

const wait = (ms: number): Promise<void> =>
    new Promise<void>((resolve) => setTimeout(resolve, ms));

const waitUntilOpening = async (
    funded: IFundedWallet,
): Promise<void> => {
    while (
        !funded.client.getWalletManager().getBySignerId(funded.signerId)
    ) {
        await nextTurn();
    }
};

const hasStoredReservations = (signerId: string): Promise<boolean> =>
    readStoredReservations(signerId).then(
        (records: ITransactionReservationsStorageRecord[]) =>
            records.length > 0,
        () => true,
    );

const waitUntilNoStoredReservations = async (
    signerId: string,
): Promise<void> => {
    const deadline: number = performance.now() + STORAGE_RELEASE_WAIT_LIMIT_MS;

    while (await hasStoredReservations(signerId)) {
        assert.ok(
            performance.now() < deadline,
            "Timed out waiting for stored reservations to be released",
        );

        await wait(STORAGE_POLL_INTERVAL_MS);
    }
};

const assertFundsReleased = async (funded: IFundedWallet): Promise<void> => {
    const reservations: ITransactionReservation[] =
        await funded.client.getReservations(funded.walletId);
    const available: bigint = await funded.client.getAvailableBalance(
        funded.walletId,
        funded.accountId,
    );

    console.log("    Reservations left:", reservations.length);
    console.log("    Available balance:", available);

    assert.equal(reservations.length, 0);
    assert.equal(available, BALANCE);
};

const countSubmissions = (deployId: string): number =>
    fakeNode
        .getSubmittedDeploys()
        .filter((deploy: SignedResult) => deploy.signature === deployId)
        .length;

test.before(async () => {
    fakeNode = await startFakeNode();
});

test.after(async () => {
    await fakeNode.close();
});

test.beforeEach(() => {
    fakeNode.setBalance(BALANCE);
    fakeNode.setSubmitOutcome({ kind: "accepted" });
    fakeNode.setFinalizationStatus({ state: "Pending" });
    fakeNode.onBeforeSubmitResponse(async () => {});
});

test.afterEach(async () => {
    StorageManager.saveTransactionReservation = originalSaveReservation;

    await StorageManager.clear();
});

test("the reservation is persisted before the deploy is submitted", async () => {
    console.log("\n=== RESERVATION IS PERSISTED BEFORE SUBMIT ===");

    const funded: IFundedWallet = await createFundedWallet();

    let storedAtSubmitTime: number = -1;

    fakeNode.onBeforeSubmitResponse(async () => {
        const records: ITransactionReservationsStorageRecord[] =
            await readStoredReservations(funded.signerId);

        storedAtSubmitTime = records.length;
    });

    await funded.transfer();

    console.log("    Stored reservations seen by the node:", storedAtSubmitTime);

    assert.equal(storedAtSubmitTime, 1);

    await funded.client.close();
});

test("the deploy id is the local signature, known before the node answers", async () => {
    console.log("\n=== DEPLOY ID COMES FROM THE SIGNATURE ===");

    const funded: IFundedWallet = await createFundedWallet();

    const result: IReservedOperationResult = await funded.transfer();
    const submitted: SignedResult[] = fakeNode.getSubmittedDeploys();
    const signature: string = submitted[submitted.length - 1].signature;

    console.log("    Returned deploy id:", result.deployId);

    assert.equal(result.deployId, signature);

    await funded.client.close();
});

test("selecting a canary network switches native transfers, signing and reserved gas together", async () => {
    const { client, walletId, accountId, transfer } = await createFundedWallet(true);
    try {
        assert.equal(client.getTransferGasReserve(), MAX_PHLO_CHARGE);
        const ordinary = await client.signDeploy({ walletId, accountId, term: "Nil" });
        assert.equal(ordinary.data.phloLimit, DEFAULT_PHLO_LIMIT);
        assert.equal(ordinary.deployDataProtoBase64, undefined);

        client.setNetwork("Canary");
        assert.equal(client.getTransferGasReserve(), 765_000n);
        const signed = await client.signDeploy({ walletId, accountId, term: "Nil" });
        assert.equal(signed.deployId, signed.signature);
        assert.ok(signed.deployDataProtoBase64);

        const required = TRANSFER_AMOUNT + 765_000n;
        const before = fakeNode.getSubmittedDeploys().length;
        fakeNode.setBalance(required - 1n);
        await assert.rejects(transfer(), /Insufficient balance/);
        assert.equal(fakeNode.getSubmittedDeploys().length, before);
        fakeNode.setBalance(required);
        const result = await transfer();
        const submitted = fakeNode.getSubmittedDeploys()[before];
        assert.equal(result.deployId, submitted.signature);
        assert.equal(submitted.deployDataProtoBase64, undefined);
        assert.equal(submitted.deployId, undefined);
        assert.equal(submitted.data.phloLimit, 765_000);
        assert.equal(submitted.data.phloPrice, "1");
        assert.match(submitted.data.term, /rho:rev:wallet/);
        assert.equal(await client.getAvailableBalance(walletId, accountId), 0n);
    } finally {
        await client.close();
    }
});

for (const limit of [undefined, 900_000]) {
    test(`canary deploy reserves its ${limit ?? "default"} execution ceiling`, async () => {
        const { client, walletId, accountId } = await createFundedWallet(true);
        try {
            client.setNetwork("Canary");
            const ceiling = BigInt(limit ?? 765_000);
            const deploy = () => client.deploy({ walletId, accountId, term: "Nil", phloLimit: limit });
            fakeNode.setBalance(ceiling - 1n);
            await assert.rejects(deploy(), /Insufficient balance/);
            fakeNode.setBalance(ceiling);
            await deploy();
            assert.equal(await client.getAvailableBalance(walletId, accountId), 0n);
        } finally {
            await client.close();
        }
    });
}

test("a successful submit keeps the reservation live and holds the funds", async () => {
    console.log("\n=== SUCCESSFUL SUBMIT HOLDS THE FUNDS ===");

    const funded: IFundedWallet = await createFundedWallet();

    await funded.transfer();

    const reservations: ITransactionReservation[] =
        await funded.client.getReservations(funded.walletId);
    const available: bigint = await funded.client.getAvailableBalance(
        funded.walletId,
        funded.accountId,
    );
    const stored: ITransactionReservationsStorageRecord[] =
        await readStoredReservations(funded.signerId);

    console.log("    Reservations in memory:", reservations.length);
    console.log("    Available balance:", available);

    assert.equal(reservations.length, 1);
    assert.equal(stored.length, 1);
    assert.equal(available, BALANCE - RESERVED);

    await funded.client.close();
});

test("a pending Rust deploy is deploying and keeps its funds for the deploy lifetime", async () => {
    console.log("\n=== PENDING RUST DEPLOY KEEPS A LONG RESERVATION ===");

    const funded: IFundedWallet = await createFundedWallet();

    const operation: IReservedOperationResult = await funded.transfer();

    const status: IDeployStatusResult =
        await new Promise<IDeployStatusResult>((resolve) => {
            operation.subscribe({ onStatus: resolve });
        });

    const reservations: ITransactionReservation[] =
        await funded.client.getReservations(funded.walletId);
    const stored: ITransactionReservationsStorageRecord[] =
        await readStoredReservations(funded.signerId);
    const remainingMs: number =
        reservations[0].expirationTime - Date.now();

    console.log("    First watched status:", status.status);
    console.log("    Reservation lifetime left:", remainingMs);
    console.log("    Stored reservations:", stored.length);

    assert.equal(status.status, DeployStatus.DEPLOYING);
    assert.equal(reservations.length, 1);
    assert.equal(stored.length, 1);
    assert.ok(remainingMs >= DEPLOY_PENDING_EXPIRATION_TIME - 5_000);

    await funded.client.close();
});

test("an explicit node refusal rolls the reservation back", async () => {
    console.log("\n=== EXPLICIT REFUSAL ROLLS BACK ===");

    const funded: IFundedWallet = await createFundedWallet();

    fakeNode.setSubmitOutcome({ kind: "refused", status: 400 });

    const error: unknown = await captureError(funded.transfer);

    const reservations: ITransactionReservation[] =
        await funded.client.getReservations(funded.walletId);
    const stored: ITransactionReservationsStorageRecord[] =
        await readStoredReservations(funded.signerId);
    const available: bigint = await funded.client.getAvailableBalance(
        funded.walletId,
        funded.accountId,
    );

    console.log("    Error:", (error as Error).constructor.name);
    console.log("    Reservations left:", reservations.length);
    console.log("    Available balance:", available);

    assert.ok(error instanceof DeploySubmissionRejectedError);
    assert.equal(
        (error as DeploySubmissionRejectedError).code,
        CustomErrorCode.DEPLOY_SUBMISSION_REJECTED,
    );
    assert.equal(reservations.length, 0);
    assert.equal(stored.length, 0);
    assert.equal(available, BALANCE);

    await funded.client.close();
});

for (const code of ADMISSION_CODES) {
    test(`an explicit ${code} rolls the reservation back without retrying`, async () => {
        console.log(`\n=== ${code} ROLLS BACK ===`);

        const funded: IFundedWallet = await createFundedWallet();

        fakeNode.setSubmitOutcome({ kind: "admission", code });

        const error: unknown = await captureError(funded.transfer);

        console.log("    Error:", (error as Error).constructor.name);

        assert.ok(error instanceof DeployAdmissionRefusedError);
        assert.equal(error.admissionCode, code);
        assert.equal(countSubmissions(error.deployId), 1);
        assert.equal((await readStoredReservations(funded.signerId)).length, 0);

        await assertFundsReleased(funded);

        await funded.client.close();
    });
}

test("an unbonded validator releases the stored reservation after one submission", async () => {
    console.log("\n=== UNBONDED VALIDATOR ROLLS BACK ===");

    const funded: IFundedWallet = await createFundedWallet();

    fakeNode.setSubmitOutcome({
        kind: "admission",
        code: "validator_not_bonded",
    });

    const error: unknown = await captureError(funded.transfer);

    console.log("    Error:", (error as Error).constructor.name);

    assert.ok(error instanceof DeployRefusedError);
    assert.equal(error.code, CustomErrorCode.VALIDATOR_NOT_BONDED);
    assert.equal(error.retryable, false);
    assert.equal(countSubmissions(error.deployId), 1);
    assert.equal((await readStoredReservations(funded.signerId)).length, 0);

    await assertFundsReleased(funded);

    await funded.client.close();
});

test("a full deploy queue rolls the reservation back and reports its wait", async () => {
    console.log("\n=== FULL DEPLOY QUEUE ROLLS BACK ===");

    const funded: IFundedWallet = await createFundedWallet();

    fakeNode.setSubmitOutcome({
        kind: "queueFull",
        retryAfterSecs: QUEUE_RETRY_AFTER_SECS,
        message: QUEUE_FULL_MESSAGE,
    });

    const error: unknown = await captureError(funded.transfer);

    console.log("    Error:", (error as Error).constructor.name);

    assert.ok(error instanceof DeployQueueRefusedError);
    assert.equal(error.queueCode, "deploy_queue_full");
    assert.equal(error.retryAfterMs, QUEUE_RETRY_AFTER_MS);
    assert.equal(error.retryable, false);
    assert.equal(countSubmissions(error.deployId), 1);
    assert.equal((await readStoredReservations(funded.signerId)).length, 0);

    await assertFundsReleased(funded);

    await funded.client.close();
});

test("a deployer share refusal is submitted once and leaves the retry to the caller", async () => {
    console.log("\n=== DEPLOYER SHARE REFUSAL IS NOT RESENT ===");

    const funded: IFundedWallet = await createFundedWallet();

    fakeNode.setSubmitOutcome({
        kind: "queueFull",
        cause: "deployer_share",
        retryAfterSecs: QUEUE_RETRY_AFTER_SECS,
        message: QUEUE_FULL_MESSAGE,
    });

    const error: unknown = await captureError(funded.transfer);

    console.log("    Error:", (error as Error).constructor.name);

    assert.ok(error instanceof DeployQueueRefusedError);
    assert.equal(error.queueCause, "deployer_share");
    assert.equal(error.retryAfterMs, QUEUE_RETRY_AFTER_MS);
    assert.equal(error.retryable, true);
    assert.equal(countSubmissions(error.deployId), 1);
    assert.equal((await readStoredReservations(funded.signerId)).length, 0);

    await assertFundsReleased(funded);

    await funded.client.close();
});

test("409 duplicate_deploy keeps the reservation and watches the deploy", async () => {
    console.log("\n=== 409 DUPLICATE DEPLOY KEEPS THE RESERVATION ===");

    const funded: IFundedWallet = await createFundedWallet();

    fakeNode.setSubmitOutcome({ kind: "duplicate" });

    const operation: IReservedOperationResult = await funded.transfer();

    const status: IDeployStatusResult = await new Promise<IDeployStatusResult>(
        (resolve) => {
            operation.subscribe({ onStatus: resolve });
        },
    );

    const reservations: ITransactionReservation[] =
        await funded.client.getReservations(funded.walletId);
    const stored: ITransactionReservationsStorageRecord[] =
        await readStoredReservations(funded.signerId);
    const available: bigint = await funded.client.getAvailableBalance(
        funded.walletId,
        funded.accountId,
    );

    console.log("    Deploy id:", operation.deployId);
    console.log("    First watched status:", status.status);
    console.log("    Reservations:", reservations.length);
    console.log("    Available balance:", available);

    assert.equal(countSubmissions(operation.deployId), 1);
    assert.equal(reservations.length, 1);
    assert.equal(reservations[0].details.deployId, operation.deployId);
    assert.equal(stored.length, 1);
    assert.equal(available, BALANCE - RESERVED);

    await funded.client.close();
});

for (const { state, detail } of VERDICT_CASES) {
    test(`a validator verdict ${state} ends the watch and releases the reservation`, async (t) => {
        console.log(`\n=== VERDICT ${state} RELEASES THE RESERVATION ===`);

        const funded: IFundedWallet = await createFundedWallet();

        t.after(() => funded.client.close());

        fakeNode.setFinalizationStatus({
            state,
            queue_state: state.toLowerCase(),
            detail: detail ?? null,
        });

        const operation: IReservedOperationResult = await funded.transfer();

        const error: Error = await new Promise<Error>((resolve) => {
            operation.subscribe({ onError: resolve });
        });

        console.log("    Error:", error.constructor.name);

        assert.ok(error instanceof DeployVerdictError);
        assert.equal(error.state, state);
        assert.equal(error.deployId, operation.deployId);
        assert.equal(error.detail, detail);

        await waitUntilNoStoredReservations(funded.signerId);
        await assertFundsReleased(funded);
    });
}

for (const state of HOLDING_VALIDATOR_STATES) {
    test(`a ${state} validator answer without an observer block keeps the reservation`, async () => {
        console.log(`\n=== ${state} VALIDATOR ANSWER KEEPS THE RESERVATION ===`);

        const funded: IFundedWallet = await createFundedWallet();

        fakeNode.setFinalizationStatus({ state });

        const operation: IReservedOperationResult = await funded.transfer();

        const status: IDeployStatusResult =
            await new Promise<IDeployStatusResult>((resolve) => {
                operation.subscribe({ onStatus: resolve });
            });

        const reservations: ITransactionReservation[] =
            await funded.client.getReservations(funded.walletId);

        console.log("    First status:", status.status);
        console.log("    Reservations:", reservations.length);

        assert.ok(!isDeployVerdictStatus(status.status));
        assert.equal(reservations.length, 1);

        await funded.client.close();
    });
}

test("a dropped connection keeps the reservation and the held funds", async () => {
    console.log("\n=== DROPPED CONNECTION KEEPS THE RESERVATION ===");

    const funded: IFundedWallet = await createFundedWallet();

    fakeNode.setSubmitOutcome({ kind: "dropped" });

    const error: unknown = await captureError(funded.transfer);

    const reservations: ITransactionReservation[] =
        await funded.client.getReservations(funded.walletId);
    const stored: ITransactionReservationsStorageRecord[] =
        await readStoredReservations(funded.signerId);
    const available: bigint = await funded.client.getAvailableBalance(
        funded.walletId,
        funded.accountId,
    );

    console.log("    Error:", (error as Error).constructor.name);
    console.log("    Reservations left:", reservations.length);
    console.log("    Available balance:", available);

    assert.ok(error instanceof ApiRequestError);
    assert.ok(!(error instanceof DeploySubmissionRejectedError));
    assert.equal(reservations.length, 1);
    assert.equal(stored.length, 1);
    assert.equal(available, BALANCE - RESERVED);

    await funded.client.close();
});

test("a node failure without a verdict keeps the reservation", async () => {
    console.log("\n=== SERVER ERROR KEEPS THE RESERVATION ===");

    const funded: IFundedWallet = await createFundedWallet();

    fakeNode.setSubmitOutcome({ kind: "unavailable", status: 503 });

    const error: unknown = await captureError(funded.transfer);

    const reservations: ITransactionReservation[] =
        await funded.client.getReservations(funded.walletId);
    const stored: ITransactionReservationsStorageRecord[] =
        await readStoredReservations(funded.signerId);

    console.log("    Error:", (error as Error).constructor.name);
    console.log("    Reservations left:", reservations.length);

    assert.ok(!(error instanceof DeploySubmissionRejectedError));
    assert.equal(reservations.length, 1);
    assert.equal(stored.length, 1);

    await funded.client.close();
});

test("an explicit node refusal of a deploy rolls its reservation back", async () => {
    console.log("\n=== EXPLICIT DEPLOY REFUSAL ROLLS BACK ===");

    const funded: IFundedWallet = await createFundedWallet();

    fakeNode.setSubmitOutcome({ kind: "refused", status: 400 });

    const error: unknown = await captureError(() =>
        funded.client.deploy({
            walletId: funded.walletId,
            accountId: funded.accountId,
            term: "Nil",
        }),
    );

    const reservations: ITransactionReservation[] =
        await funded.client.getReservations(funded.walletId);
    const stored: ITransactionReservationsStorageRecord[] =
        await readStoredReservations(funded.signerId);
    const available: bigint = await funded.client.getAvailableBalance(
        funded.walletId,
        funded.accountId,
    );

    console.log("    Error:", (error as Error).constructor.name);
    console.log("    Reservations left:", reservations.length);
    console.log("    Available balance:", available);

    assert.ok(error instanceof DeploySubmissionRejectedError);
    assert.equal(reservations.length, 0);
    assert.equal(stored.length, 0);
    assert.equal(available, BALANCE);

    await funded.client.close();
});

test("closing the wallet before the deploy reaches the node cancels the submission", async () => {
    console.log("\n=== WALLET CLOSED BEFORE THE SUBMIT ===");

    const funded: IFundedWallet = await createFundedWallet();

    const submittedBefore: number = fakeNode.getSubmittedDeploys().length;

    const heldSave: IHeldStep = holdReservationSave();
    const transferring: Promise<unknown> = captureError(funded.transfer);

    await heldSave.reached;

    funded.client.closeWallet(funded.walletId);
    heldSave.release();

    const error: unknown = await transferring;

    const stored: ITransactionReservationsStorageRecord[] =
        await readStoredReservations(funded.signerId);
    const submittedAfter: number = fakeNode.getSubmittedDeploys().length;

    console.log("    Error:", (error as Error).constructor.name);
    console.log("    Deploys sent to the node:", submittedAfter - submittedBefore);
    console.log("    Stored reservations:", stored.length);

    assert.ok(error instanceof DomainClosedError);
    assert.equal(submittedAfter, submittedBefore);
    assert.equal(stored.length, 0);

    await funded.client.close();
});

test("reopening a wallet waits for its in-flight submission before restoring reservations", async () => {
    console.log("\n=== REOPEN WAITS FOR THE IN-FLIGHT SUBMISSION ===");

    const funded: IFundedWallet = await createFundedWallet();

    fakeNode.setSubmitOutcome({ kind: "refused", status: 400 });

    const heldSubmit: IHeldStep = fakeNode.holdSubmitResponse();
    const transferring: Promise<unknown> = captureError(funded.transfer);

    await heldSubmit.reached;

    funded.client.closeWallet(funded.walletId);

    const reopening: Promise<Wallet> = funded.client.openWallet(
        funded.signerId,
        PASSWORD,
    );

    await waitUntilOpening(funded);
    await wait(RESTORE_GRACE_MS);

    heldSubmit.release();

    const transferError: unknown = await transferring;
    const reopened: Wallet = await reopening;

    const reservations: ITransactionReservation[] =
        await funded.client.getReservations(reopened.getId());
    const stored: ITransactionReservationsStorageRecord[] =
        await readStoredReservations(funded.signerId);

    console.log("    Transfer error:", (transferError as Error).constructor.name);
    console.log("    Restored reservations:", reservations.length);

    assert.ok(transferError instanceof DeploySubmissionRejectedError);
    assert.equal(reservations.length, 0);
    assert.equal(stored.length, 0);

    await funded.client.close();
});

test("reopening a wallet is refused while its submission stays unsettled past the timeout", async (t) => {
    console.log("\n=== REOPEN REFUSED FOR AN UNSETTLED SUBMISSION ===");

    const funded: IFundedWallet = await createFundedWallet();

    const heldSave: IHeldStep = holdReservationSave();
    const transferring: Promise<unknown> = captureError(funded.transfer);

    await heldSave.reached;

    funded.client.closeWallet(funded.walletId);

    t.mock.timers.enable({ apis: ["setTimeout"] });

    let isSettled: boolean = false;

    const reopening: Promise<unknown> = captureError(() =>
        funded.client.openWallet(funded.signerId, PASSWORD),
    ).finally(() => {
        isSettled = true;
    });

    const startedAt: number = performance.now();

    while (!isSettled && performance.now() - startedAt < SETTLE_WAIT_LIMIT_MS) {
        await nextTurn();
        t.mock.timers.tick(SUBMISSION_SETTLE_TIMEOUT_MS);
    }

    t.mock.timers.reset();

    const openError: unknown = await reopening;

    heldSave.release();

    const transferError: unknown = await transferring;
    const stored: ITransactionReservationsStorageRecord[] =
        await readStoredReservations(funded.signerId);

    console.log("    Open error:", (openError as Error)?.constructor.name);
    console.log("    Transfer error:", (transferError as Error).constructor.name);

    assert.ok(openError instanceof WalletActionInProgressError);
    assert.equal(
        (openError as WalletActionInProgressError).action,
        WalletAction.SUBMIT_DEPLOY,
    );
    assert.equal(
        funded.client.getWalletManager().getBySignerId(funded.signerId),
        null,
    );
    assert.ok(transferError instanceof DomainClosedError);
    assert.equal(stored.length, 0);

    await funded.client.close();
});

test("only a client-side status counts as a refusal by the server", () => {
    console.log("\n=== SUBMIT FAILURE CLASSIFICATION ===");

    const withResponse = (status: number): unknown =>
        Object.assign(new Error("request failed"), {
            isAxiosError: true,
            response: { status },
        });

    const withoutResponse: unknown = Object.assign(new Error("socket hang up"), {
        isAxiosError: true,
    });

    console.log("    400:", isRejectedByServer(withResponse(400)));
    console.log("    503:", isRejectedByServer(withResponse(503)));
    console.log("    no response:", isRejectedByServer(withoutResponse));

    assert.equal(isRejectedByServer(withResponse(400)), true);
    assert.equal(isRejectedByServer(withResponse(422)), true);
    assert.equal(isRejectedByServer(withResponse(500)), false);
    assert.equal(isRejectedByServer(withResponse(503)), false);
    assert.equal(isRejectedByServer(withoutResponse), false);
    assert.equal(isRejectedByServer(new Error("plain")), false);
});

test("a submit 429 is attempted once and keeps the persisted Rust reservation", async () => {
    const funded = await createFundedWallet();
    try {
        const before = fakeNode.getSubmittedDeploys().length;
        fakeNode.setSubmitOutcome({ kind: "unavailable", status: 429 });

        await assert.rejects(funded.transfer(), DeploySubmissionUnknownError);
        assert.equal(fakeNode.getSubmittedDeploys().length, before + 1);
        assert.equal((await readStoredReservations(funded.signerId)).length, 1);
        assert.equal((await funded.client.getReservations(funded.walletId)).length, 1);
    } finally {
        await funded.client.close();
    }
});

for (const resume of ["activate", "reopen"]) {
    test(`an unsubmitted external reservation holds funds and can resume after ${resume}`, { timeout: 5_000 }, async () => {
        const funded = await createFundedWallet();
        const { client, walletId, accountId, signerId } = funded;
        try {
            const before = fakeNode.getDeployStatusReadCount();
            const reservation = await client.addTransactionReservation({
                walletId,
                accountId,
                kind: "deploy",
                deployId: "external-bridge-lock",
                gasCost: 0n,
                pendingAmount: TRANSFER_AMOUNT,
            }, undefined, { deferMonitoring: true });

            const updated = await client.updateTransactionReservation(reservation.id, {
                walletId,
                accountId,
                kind: "deploy",
                deployId: "external-bridge-lock",
                gasCost: 0n,
                pendingAmount: TRANSFER_AMOUNT,
            });
            const timestamp = updated.details.timestamp.getTime();
            const listed = (await client.getReservations(walletId))[0];
            for (const exposed of [reservation, updated, listed]) {
                exposed.networkId = "other-network";
                exposed.pendingAmount = "0";
                exposed.details.deployId = "other-deploy";
                exposed.details.timestamp.setTime(0);
            }
            const [actual] = await client.getReservations(walletId);
            assert.equal(actual.networkId, FAKE_NETWORK);
            assert.equal(actual.details.deployId, "external-bridge-lock");
            assert.equal(actual.details.timestamp.getTime(), timestamp);
            assert.equal((await readStoredReservations(signerId)).length, 1);
            assert.equal(await client.getAvailableBalance(walletId, accountId), BALANCE - TRANSFER_AMOUNT);
            assert.equal(fakeNode.getDeployStatusReadCount(), before);
            fakeNode.setFinalizationStatus({ state: DeployStatus.REJECTED });

            if (resume === "activate") {
                client.startReservationMonitoring(walletId, reservation.id);
                client.startReservationMonitoring(walletId, reservation.id);
            } else {
                client.closeWallet(walletId);
                await client.openWallet(signerId, PASSWORD);
            }
            await waitUntilNoStoredReservations(signerId);
            assert.ok(fakeNode.getDeployStatusReadCount() > before);
        } finally {
            await client.close();
        }
    });
}

test("available balance forwards the background schedule to the node read", async (t) => {
    const { client, walletId, accountId } = await createFundedWallet();
    try {
        const options = { background: true, schedule: {} };
        t.mock.method(Math, "random", () => 0.5);
        const url = fakeNode.networksConfig[FAKE_NETWORK].ReadOnlyURL;
        await assert.rejects(client.getReadRateLimiter().runRead(url, async () =>
            new Response(null, { status: 429, headers: { "Retry-After": "10" } })),
            ReadRateLimitError);
        await assert.rejects(client.getAvailableBalance(walletId, accountId, options),
            (error: unknown) => error instanceof BalanceUnavailableError &&
                error.retryAtMs !== undefined && error.resumeAtMs === error.retryAtMs + 501);
    } finally {
        await client.close();
    }
});
