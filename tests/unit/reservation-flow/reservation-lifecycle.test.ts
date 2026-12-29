import test from "node:test";
import assert from "node:assert/strict";

import Client, { TTransactionReservationRequest } from "@domains/Client";
import Wallet from "@domains/Wallet";
import Account from "@domains/Account";
import StorageManager from "@services/StorageManager";
import StorageAccessGuard from "@services/StorageAccessGuard";
import TransactionReservationsManager from "@services/TransactionReservationsManager";
import WalletManager from "@services/WalletManager";
import ReservationAdapter from "@domains/ReservationAdapter";
import { ITransactionReservation } from "@domains/Transaction";
import { ITransactionReservationsStorageRecord } from "@domains/TransactionReservationsStorageRepository";
import { INetworkConfig, INetworkRecord, NetworkId } from "@domains/Network";
import { DeployStatus } from "@domains/Deploy";
import {
    DeployVerdictError,
    DomainClosedError,
    OperationsSuspendedError,
} from "@domains/CustomError";
import {
    DEPLOY_STATUS_POLLING_TIMEOUT,
    NATIVE_TOKEN_DECIMALS_AMOUNT,
} from "@config/index";
import {
    FAKE_NETWORK,
    IFakeNode,
    IHeldStep,
    createHeldStep,
    startFakeNode,
} from "./fakeNode";
import { createTestSignal } from "../utils/test-signal";

const PRIVATE_KEY_HEX =
    "7e4c2412f4694ea426d7f7adbfdfdec46fb0396b491d530a740cfa4761851d35";

const PASSWORD = "12345678";

const STORAGE_OPTIONS = { nodeStorageDir: ".tmp/reservation-lifecycle" };

const BALANCE: bigint = 1_000_000_000n;
const TRANSFER_AMOUNT: bigint = 100_000_000n;

const WATCH_INTERVAL_MS = 5;
const WATCH_TIMEOUT_MS = 30;
const VERDICT_RESERVATION_ID = "verdict-deploy";
const TIMEOUT_RESERVATION_ID = "timeout-deploy";

const privateKey: Uint8Array = Uint8Array.from(
    Buffer.from(PRIVATE_KEY_HEX, "hex"),
);

interface IFundedWallet {
    client: Client;
    walletId: string;
    signerId: string;
    transfer: () => Promise<unknown>;
}

let fakeNode: IFakeNode;

const createClient = (): Promise<Client> =>
    Client.create({
        networksConfig: fakeNode.networksConfig,
        defaultNetwork: FAKE_NETWORK,
        storageOptions: STORAGE_OPTIONS,
    });

const createFundedWallet = async (): Promise<IFundedWallet> => {
    const client: Client = await createClient();

    const wallet: Wallet = await client.createPrivateKeyWallet(
        { privateKey, accountName: "Funded account" },
        PASSWORD,
    );

    const account: Account = wallet.getAccounts()[0];
    const walletId: string = wallet.getId();

    await client.unlockWallet(walletId, PASSWORD);

    return {
        client,
        walletId,
        signerId: wallet.getSigner().getId(),
        transfer: () =>
            client.transfer({
                walletId,
                accountId: account.getId(),
                to: account.getAddress(),
                amount: TRANSFER_AMOUNT,
            }),
    };
};

const readStoredReservations = async (
    signerId: string,
): Promise<ITransactionReservationsStorageRecord[]> =>
    StorageManager.getTransactionReservationsBySignerId(signerId);

const createReservation = (
    id: string,
    networkId: NetworkId,
): ITransactionReservation => ({
    id,
    networkId,
    nativeTokenDecimals: NATIVE_TOKEN_DECIMALS_AMOUNT,
    accountId: "account-id",
    pendingAmount: "1000",
    expirationTime: Date.now() + 5 * 60 * 1000,
    kind: "transfer",
    details: {
        deployId: id,
        timestamp: new Date(),
        from: "sender-address",
        to: "recipient-address",
    },
});

const captureError = async (operation: () => Promise<unknown>) => {
    try {
        await operation();
    } catch (error: unknown) {
        return error;
    }

    return null;
};

const nextTurn = (): Promise<void> =>
    new Promise<void>((resolve) => setImmediate(resolve));

const originalDeleteReservation = StorageManager.deleteTransactionReservation;

const holdReservationDelete = (events: string[]): IHeldStep => {
    const step: IHeldStep = createHeldStep();

    StorageManager.deleteTransactionReservation = async (
        ...args: Parameters<typeof originalDeleteReservation>
    ) => {
        events.push("delete:started");

        await step.wait();

        await originalDeleteReservation(...args);

        events.push("delete:finished");
    };

    return step;
};

const createExternalReservationRequest = (
    walletId: string,
    accountId: string,
): TTransactionReservationRequest => ({
    walletId,
    accountId,
    kind: "deploy",
    deployId: "external-deploy",
    pendingAmount: 1_000n,
    gasCost: 0n,
});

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
    StorageManager.deleteTransactionReservation = originalDeleteReservation;

    await StorageManager.clear();
});

test("removing a wallet deletes the persisted reservations of its signer", async () => {
    console.log("\n=== REMOVING A WALLET CLEARS ITS RESERVATIONS ===");

    const funded: IFundedWallet = await createFundedWallet();

    await funded.transfer();

    const beforeRemoval: ITransactionReservationsStorageRecord[] =
        await readStoredReservations(funded.signerId);

    await funded.client.removeWallet(funded.walletId);

    const afterRemoval: ITransactionReservationsStorageRecord[] =
        await readStoredReservations(funded.signerId);

    console.log("    Stored before removal:", beforeRemoval.length);
    console.log("    Stored after removal:", afterRemoval.length);

    assert.equal(beforeRemoval.length, 1);
    assert.equal(afterRemoval.length, 0);

    await funded.client.close();
});

test("a reservation survives closing and reopening the wallet", async () => {
    console.log("\n=== RESERVATION SURVIVES A WALLET REOPEN ===");

    const funded: IFundedWallet = await createFundedWallet();

    await funded.transfer();

    funded.client.closeWallet(funded.walletId);

    const reopened: Wallet = await funded.client.openWallet(
        funded.signerId,
        PASSWORD,
    );

    const reservations: ITransactionReservation[] =
        await funded.client.getReservations(reopened.getId());

    console.log("    Reservations after reopen:", reservations.length);

    assert.equal(reservations.length, 1);

    await funded.client.close();
});

test("a closed reservations manager stops tracking new reservations", async () => {
    console.log("\n=== CLOSED MANAGER IGNORES NEW RESERVATIONS ===");

    const client: Client = await createClient();
    const networkId: NetworkId = client.getNetworks()[0].id;

    const manager: TransactionReservationsManager =
        new TransactionReservationsManager([]);

    manager.add("before-close", createReservation("before-close", networkId));

    const trackedWhileActive: number = manager.getAll().length;

    manager.close();
    manager.add("after-close", createReservation("after-close", networkId));

    console.log("    Tracked while active:", trackedWhileActive);
    console.log("    Active after close:", manager.isActive());
    console.log("    Tracked after close:", manager.getAll().length);

    assert.equal(trackedWhileActive, 1);
    assert.equal(manager.isActive(), false);
    assert.equal(manager.getAll().length, 0);

    manager.close();

    await client.close();
});

test("a deploy verdict releases a tracked reservation through onReleased", async () => {
    console.log("\n=== VERDICT RELEASES THROUGH ON RELEASED ===");

    const client: Client = await createClient();
    const networkId: NetworkId = client.getNetworks()[0].id;
    const events: string[] = [];

    let markReleased!: () => void;

    const released: Promise<void> = new Promise<void>((resolve) => {
        markReleased = resolve;
    });

    fakeNode.setFinalizationStatus({ state: DeployStatus.REJECTED });

    const manager: TransactionReservationsManager =
        new TransactionReservationsManager([], {
            onReleased: (
                _reservation: ITransactionReservation,
                verdict: DeployVerdictError,
            ) => {
                events.push(`onReleased:${verdict.state}`);
                markReleased();
            },
            onFailed: (_reservation: ITransactionReservation, error: Error) => {
                events.push(`onFailed:${error.constructor.name}`);
            },
            watchOptions: { intervalMs: WATCH_INTERVAL_MS },
        });

    manager.add(
        VERDICT_RESERVATION_ID,
        createReservation(VERDICT_RESERVATION_ID, networkId),
    );

    await released;

    console.log("    Events:", events);
    console.log("    Tracked after verdict:", manager.getAll().length);

    assert.deepEqual(events, [`onReleased:${DeployStatus.REJECTED}`]);
    assert.equal(manager.get(VERDICT_RESERVATION_ID), null);

    manager.close();

    await client.close();
});

test("a throwing verdict subscriber does not block the other subscriber or the release", async () => {
    console.log("\n=== THROWING SUBSCRIBER DOES NOT BLOCK THE RELEASE ===");

    const client: Client = await createClient();
    const networkId: NetworkId = client.getNetworks()[0].id;
    const events: string[] = [];

    const { promise: reported, resolve: markReported } = createTestSignal();

    fakeNode.setFinalizationStatus({ state: DeployStatus.REJECTED });

    const manager: TransactionReservationsManager =
        new TransactionReservationsManager([], {
            onReleased: (
                _reservation: ITransactionReservation,
                verdict: DeployVerdictError,
            ) => {
                events.push(`onReleased:${verdict.state}`);
            },
            onFailed: (_reservation: ITransactionReservation, error: Error) => {
                events.push(`onFailed:${error.constructor.name}`);
            },
            watchOptions: { intervalMs: WATCH_INTERVAL_MS },
        });

    manager.add(
        VERDICT_RESERVATION_ID,
        createReservation(VERDICT_RESERVATION_ID, networkId),
    );

    manager.subscribe(VERDICT_RESERVATION_ID, {
        onVerdict: () => {
            events.push("throwing:onVerdict");

            throw new Error("Subscriber failure");
        },
    });

    manager.subscribe(VERDICT_RESERVATION_ID, {
        onVerdict: (verdict: DeployVerdictError) => {
            events.push(`second:onVerdict:${verdict.state}`);
        },
        onError: (error: Error) => {
            events.push(`second:onError:${error.constructor.name}`);
            markReported();
        },
    });

    await reported;

    console.log("    Events:", events);
    console.log("    Tracked after verdict:", manager.getAll().length);

    assert.deepEqual(events, [
        "throwing:onVerdict",
        `second:onVerdict:${DeployStatus.REJECTED}`,
        `onReleased:${DeployStatus.REJECTED}`,
        "second:onError:DeployVerdictError",
    ]);
    assert.equal(manager.get(VERDICT_RESERVATION_ID), null);

    manager.close();

    await client.close();
});

test("onReleased and onError wait for the reservation to leave storage", async () => {
    console.log("\n=== VERDICT NOTIFICATIONS WAIT FOR THE STORAGE ===");

    const client: Client = await createClient();
    const networkId: NetworkId = client.getNetworks()[0].id;
    const events: string[] = [];

    const { promise: reported, resolve: markReported } = createTestSignal();

    const deletion: IHeldStep = holdReservationDelete(events);

    fakeNode.setFinalizationStatus({ state: DeployStatus.REJECTED });

    const adapter: ReservationAdapter = new ReservationAdapter(
        [createReservation(VERDICT_RESERVATION_ID, networkId)],
        {
            onReleased: (
                _reservation: ITransactionReservation,
                verdict: DeployVerdictError,
            ) => {
                events.push(`onReleased:${verdict.state}`);
            },
            watchCallbacks: {
                onError: (error: Error) => {
                    events.push(`onError:${error.constructor.name}`);
                    markReported();
                },
            },
            watchOptions: { intervalMs: WATCH_INTERVAL_MS },
        },
    );

    await deletion.reached;
    await nextTurn();

    const eventsWhileDeleting: string[] = [...events];

    deletion.release();

    await reported;

    console.log("    Events while deleting:", eventsWhileDeleting);
    console.log("    Events:", events);

    assert.deepEqual(eventsWhileDeleting, ["delete:started"]);
    assert.deepEqual(events, [
        "delete:started",
        "delete:finished",
        `onReleased:${DeployStatus.REJECTED}`,
        "onError:DeployVerdictError",
    ]);

    adapter.dispose();

    await client.close();
});

test("background release waits for exclusive storage access", async (t) => {
    const client: Client = await createClient();
    const networkId: NetworkId = client.getNetworks()[0].id;
    const deletion = t.mock.method(
        StorageManager,
        "deleteTransactionReservation",
    );
    const transfer: IHeldStep = createHeldStep();
    const transferring: Promise<void> = StorageAccessGuard.runExclusive(
        transfer.wait,
    );

    await transfer.reached;

    const { promise: verdict, resolve: markVerdict } = createTestSignal();
    const { promise: reported, resolve: markReported } = createTestSignal();
    const errors: Error[] = [];

    fakeNode.setFinalizationStatus({ state: DeployStatus.REJECTED });

    const adapter: ReservationAdapter = new ReservationAdapter(
        [createReservation(VERDICT_RESERVATION_ID, networkId)],
        {
            watchCallbacks: {
                onVerdict: markVerdict,
                onError: (error: Error) => {
                    errors.push(error);
                    markReported();
                },
            },
            watchOptions: { intervalMs: WATCH_INTERVAL_MS },
        },
    );

    try {
        await verdict;

        assert.equal(adapter.getReservations().length, 1);
        assert.equal(deletion.mock.callCount(), 0);
        assert.equal(errors.length, 0);

        transfer.release();
        await transferring;
        await reported;

        assert.equal(adapter.getReservations().length, 0);
        assert.equal(deletion.mock.callCount(), 1);
        assert.equal(errors.length, 1);
        assert.ok(errors[0] instanceof DeployVerdictError);
    } finally {
        transfer.release();
        await transferring;
        adapter.dispose();
        await client.close();
    }
});

test("a rejecting async onReleased is reported instead of being lost", async (t) => {
    console.log("\n=== ASYNC ON RELEASED FAILURE IS REPORTED ===");

    const client: Client = await createClient();
    const networkId: NetworkId = client.getNetworks()[0].id;
    const failure: Error = new Error("Consumer failure");
    const consoleError = t.mock.method(console, "error", () => {});

    let markReleased!: () => void;

    const released: Promise<void> = new Promise<void>((resolve) => {
        markReleased = resolve;
    });

    fakeNode.setFinalizationStatus({ state: DeployStatus.REJECTED });

    const adapter: ReservationAdapter = new ReservationAdapter(
        [createReservation(VERDICT_RESERVATION_ID, networkId)],
        {
            onReleased: async () => {
                markReleased();

                throw failure;
            },
            watchOptions: { intervalMs: WATCH_INTERVAL_MS },
        },
    );

    await released;
    await nextTurn();

    const reportedErrors: unknown[] = consoleError.mock.calls.map(
        (call) => call.arguments[1],
    );

    console.log("    Reported errors:", reportedErrors.length);

    assert.ok(reportedErrors.includes(failure));

    adapter.dispose();

    await client.close();
});

test("a failed storage delete reports onReleaseFailed instead of onReleased", async (t) => {
    console.log("\n=== FAILED STORAGE DELETE IS REPORTED ===");

    const client: Client = await createClient();
    const networkId: NetworkId = client.getNetworks()[0].id;
    const storageFailure: Error = new Error("Storage failure");
    const events: string[] = [];

    t.mock.method(console, "error", () => {});

    StorageManager.deleteTransactionReservation = async () => {
        throw storageFailure;
    };

    let markReleaseFailed!: (error: unknown) => void;

    const releaseFailed: Promise<unknown> = new Promise<unknown>((resolve) => {
        markReleaseFailed = resolve;
    });

    fakeNode.setFinalizationStatus({ state: DeployStatus.REJECTED });

    const adapter: ReservationAdapter = new ReservationAdapter(
        [createReservation(VERDICT_RESERVATION_ID, networkId)],
        {
            onReleased: () => {
                events.push("onReleased");
            },
            onReleaseFailed: (
                _reservation: ITransactionReservation,
                error: unknown,
            ) => {
                events.push("onReleaseFailed");
                markReleaseFailed(error);
            },
            watchOptions: { intervalMs: WATCH_INTERVAL_MS },
        },
    );

    const reportedError: unknown = await releaseFailed;

    await nextTurn();

    console.log("    Events:", events);

    assert.deepEqual(events, ["onReleaseFailed"]);
    assert.equal(reportedError, storageFailure);

    adapter.dispose();

    await client.close();
});

test("a watch timeout keeps the reservation and does not call onReleased", async () => {
    console.log("\n=== WATCH TIMEOUT KEEPS THE RESERVATION ===");

    const client: Client = await createClient();
    const networkId: NetworkId = client.getNetworks()[0].id;
    const events: string[] = [];

    let markFailed!: () => void;

    const failed: Promise<void> = new Promise<void>((resolve) => {
        markFailed = resolve;
    });

    const manager: TransactionReservationsManager =
        new TransactionReservationsManager([], {
            onReleased: () => {
                events.push("onReleased");
            },
            onFailed: (_reservation: ITransactionReservation, error: Error) => {
                events.push(`onFailed:${error.constructor.name}`);
                markFailed();
            },
            watchOptions: {
                intervalMs: WATCH_INTERVAL_MS,
                timeoutMs: WATCH_TIMEOUT_MS,
            },
        });

    manager.add(
        TIMEOUT_RESERVATION_ID,
        createReservation(TIMEOUT_RESERVATION_ID, networkId),
    );

    await failed;

    console.log("    Events:", events);
    console.log("    Tracked after timeout:", manager.getAll().length);

    assert.deepEqual(events, ["onFailed:DeployTimeoutError"]);
    assert.notEqual(manager.get(TIMEOUT_RESERVATION_ID), null);

    manager.close();

    await client.close();
});

test("a pending Rust deploy keeps its watch past the fixed polling timeout", async (t) => {
    console.log("\n=== PENDING RUST DEPLOY KEEPS THE WATCH ===");

    const client: Client = await createClient();
    const networkId: NetworkId = client.getNetworks()[0].id;
    const events: string[] = [];
    const longIntervalMs: number = 2 ** 31 - 1;

    let markStatusSeen!: () => void;

    const statusSeen: Promise<void> = new Promise<void>((resolve) => {
        markStatusSeen = resolve;
    });

    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });

    const manager: TransactionReservationsManager =
        new TransactionReservationsManager(
            [createReservation(TIMEOUT_RESERVATION_ID, networkId)],
            {
                onFailed: (
                    _reservation: ITransactionReservation,
                    error: Error,
                ) => {
                    events.push(`onFailed:${error.constructor.name}`);
                },
                onExpired: () => {
                    events.push("onExpired");
                },
                watchCallbacks: {
                    onStatus: () => markStatusSeen(),
                },
                watchOptions: { intervalMs: longIntervalMs },
            },
        );

    await statusSeen;

    t.mock.timers.tick(DEPLOY_STATUS_POLLING_TIMEOUT + 1_000);

    await nextTurn();

    console.log("    Events:", events);
    console.log(
        "    Tracked after the fixed polling timeout:",
        manager.get(TIMEOUT_RESERVATION_ID) !== null,
    );

    assert.deepEqual(events, []);
    assert.notEqual(manager.get(TIMEOUT_RESERVATION_ID), null);

    manager.close();
    t.mock.timers.reset();

    await client.close();
});

test("subscribing to a closed reservations manager reports the closure", () => {
    console.log("\n=== LATE SUBSCRIBER OF A CLOSED MANAGER ===");

    const manager: TransactionReservationsManager =
        new TransactionReservationsManager([]);

    manager.close();

    const errors: Error[] = [];

    const unsubscribe: () => void = manager.subscribe("late-subscriber", {
        onError: (error: Error) => {
            errors.push(error);
        },
    });

    unsubscribe();

    console.log("    Reported errors:", errors.map((error) => error.name));

    assert.equal(errors.length, 1);
    assert.ok(errors[0] instanceof DomainClosedError);
});

test("new operations are rejected while the persistence is being cleared", async () => {
    console.log("\n=== OPERATIONS SUSPENDED DURING CLEAR ===");

    const funded: IFundedWallet = await createFundedWallet();

    const heldSubmit: IHeldStep = fakeNode.holdSubmitResponse();
    const transferring: Promise<unknown> = captureError(funded.transfer);

    await heldSubmit.reached;

    const clearing: Promise<void> = funded.client.clearPersistence();

    const createError: unknown = await captureError(() =>
        funded.client.createPrivateKeyWallet(
            { privateKey, accountName: "Created while clearing" },
            PASSWORD,
        ),
    );
    const openError: unknown = await captureError(() =>
        funded.client.openWallet(funded.signerId, PASSWORD),
    );

    heldSubmit.release();

    await transferring;
    await clearing;

    console.log("    Create error:", (createError as Error).constructor.name);
    console.log("    Open error:", (openError as Error).constructor.name);

    assert.ok(createError instanceof OperationsSuspendedError);
    assert.ok(openError instanceof OperationsSuspendedError);

    const recreated: Wallet = await funded.client.createPrivateKeyWallet(
        { privateKey, accountName: "Created after clearing" },
        PASSWORD,
    );

    assert.equal(funded.client.isWalletOpen(recreated.getId()), true);
    assert.equal((await StorageManager.getSigners()).length, 1);

    await funded.client.close();
});

test("wallet removal waits for the in-flight submission after detaching the wallet", async (t) => {
    console.log("\n=== WALLET REMOVAL DURING A SUBMISSION ===");

    const funded: IFundedWallet = await createFundedWallet();

    t.after(() => funded.client.close());

    const heldSubmit: IHeldStep = fakeNode.holdSubmitResponse();
    const transferring: Promise<unknown> = captureError(funded.transfer);

    await heldSubmit.reached;

    const walletManager: WalletManager = funded.client.getWalletManager();
    const removeWallet: WalletManager["remove"] =
        walletManager.remove.bind(walletManager);
    const { promise: detached, resolve: markDetached } = createTestSignal();

    t.mock.method(walletManager, "remove", (id: string): Wallet => {
        const wallet: Wallet = removeWallet(id);

        markDetached();

        return wallet;
    });

    let isRemoved: boolean = false;

    const removing: Promise<void> = funded.client
        .removeWallet(funded.walletId)
        .then(() => {
            isRemoved = true;
        });

    try {
        await Promise.race([detached, removing]);

        const isOpenWhileRemoving: boolean = funded.client.isWalletOpen(
            funded.walletId,
        );
        const transferError: unknown = await captureError(funded.transfer);
        const signersWhileRemoving: number = (await StorageManager.getSigners())
            .length;

        console.log("    Open while removing:", isOpenWhileRemoving);
        console.log(
            "    Transfer error:",
            (transferError as Error).constructor.name,
        );
        console.log("    Signers while removing:", signersWhileRemoving);

        assert.equal(isOpenWhileRemoving, false);
        assert.ok(transferError instanceof OperationsSuspendedError);
        assert.equal(signersWhileRemoving, 1);
        assert.equal(isRemoved, false);
    } finally {
        heldSubmit.release();
        await Promise.all([transferring, removing]);
    }

    const storedReservations: ITransactionReservationsStorageRecord[] =
        await readStoredReservations(funded.signerId);

    assert.equal((await StorageManager.getSigners()).length, 0);
    assert.equal(storedReservations.length, 0);
});

test("an external reservation cannot be moved to another account or network", async () => {
    console.log("\n=== EXTERNAL RESERVATION UPDATE TARGET ===");

    const client: Client = await createClient();

    const wallet: Wallet = await client.createHDWallet(
        { mnemonic: client.generateMnemonic(), accountName: "First" },
        PASSWORD,
    );

    const walletId: string = wallet.getId();
    const [firstAccount] = wallet.getAccounts();

    const { account: secondAccount } = await client.deriveAccount(
        walletId,
        "Second",
        PASSWORD,
    );

    await client.unlockWallet(walletId, PASSWORD);

    const reservation: ITransactionReservation =
        await client.addTransactionReservation(
            createExternalReservationRequest(walletId, firstAccount.getId()),
        );

    await assert.rejects(
        () =>
            client.updateTransactionReservation(
                reservation.id,
                createExternalReservationRequest(
                    walletId,
                    secondAccount.getId(),
                ),
            ),
        /cannot be moved to another account/,
    );

    const fakeNetworkConfig: INetworkConfig =
        fakeNode.networksConfig[FAKE_NETWORK];

    const otherNetwork: INetworkRecord = await client.addNetwork(
        "Other fake network",
        {
            ...fakeNetworkConfig,
            IndexerURL: `${fakeNetworkConfig.ValidatorURL}/other/v1/graphql`,
        },
    );

    client.setNetwork(otherNetwork.id);

    await assert.rejects(
        () =>
            client.updateTransactionReservation(
                reservation.id,
                createExternalReservationRequest(walletId, firstAccount.getId()),
            ),
        /cannot be moved to another network/,
    );

    client.setNetwork(reservation.networkId);

    const [kept] = await client.getReservations(walletId);

    console.log("    Kept account:", kept.accountId === firstAccount.getId());
    console.log("    Kept network:", kept.networkId);

    assert.equal(kept.accountId, firstAccount.getId());
    assert.equal(kept.networkId, reservation.networkId);

    await client.removeNetwork(otherNetwork.id);
    await client.close();
});
