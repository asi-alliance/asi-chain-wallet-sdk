import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";

import { RequirePassword } from "@config/index";
import Account from "@domains/Account";
import Client from "@domains/Client";
import {
    AccountBusyError,
    WalletOperationCancelledError,
} from "@domains/CustomError";
import Wallet from "@domains/Wallet";
import { NodeApiProfile } from "@domains/NodeApiProfile";
import { NetworkName, TNetworksConfig } from "@domains/Network";
import KeysManager from "@services/KeysManager";
import InsensitiveCacheStorageManager from "@services/InsensitiveCacheStorageManager";
import StorageManager from "@services/StorageManager";
import { IWalletKeyfile } from "@services/ExportKeyfileService";

const PASSWORD = "12345678";

const STORAGE_OPTIONS = { nodeStorageDir: ".tmp/client-session-policy" };

const NETWORK_NAME: NetworkName = "local";

const NETWORKS_CONFIG: TNetworksConfig = {
    [NETWORK_NAME]: {
        ValidatorURL: "http://localhost:40403",
        ReadOnlyURL: "http://localhost:40403",
        IndexerURL: "http://localhost:9090",
        nodeApiProfile: NodeApiProfile.RUST,
    },
};

const createClient = (
    autoLockMs: number,
    requirePassword?: RequirePassword,
    withInsensitiveCacheStorage: boolean = false,
): Promise<Client> =>
    Client.create({
        networksConfig: NETWORKS_CONFIG,
        defaultNetwork: NETWORK_NAME,
        storageOptions: STORAGE_OPTIONS,
        security: { autoLockMs, requirePassword },
        flags: { withInsensitiveCacheStorage },
    });

const createWallet = (client: Client): Promise<Wallet> =>
    client.createPrivateKeyWallet(
        {
            privateKey: KeysManager.generateRandomKey(),
            accountName: "Main",
        },
        PASSWORD,
    );

type TWalletStorageMethod =
    | "saveAccount"
    | "saveAccounts"
    | "updateAccount"
    | "deleteAccount"
    | "updateSigner";

const holdStorageWrite = (t: TestContext, method: TWalletStorageMethod) => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const write = StorageManager[method];

    t.mock.method(
        StorageManager,
        method,
        async (...args: unknown[]) => {
            started.resolve();
            await release.promise;

            return Reflect.apply(write, StorageManager, args);
        },
        { times: 1 },
    );
    t.after(() => release.resolve());

    return { started: started.promise, release: release.resolve };
};

const waitForStep = (
    started: Promise<void>,
    operation: Promise<unknown>,
): Promise<void> =>
    Promise.race([
        started,
        operation.then(() =>
            assert.fail("Operation completed before the held step"),
        ),
    ]);

const reopenDuringOperation = async (
    t: TestContext,
    client: Client,
    wallet: Wallet,
    releaseOperation: () => void,
    expectedReads: number,
): Promise<Wallet> => {
    const manager = client.getWalletManager();
    const open = manager.open.bind(manager);
    const openingStarted = Promise.withResolvers<void>();
    t.mock.method(manager, "open", (...args: Parameters<typeof open>) => {
        const opening: Promise<Wallet> = open(...args);
        openingStarted.resolve();

        return opening;
    });
    const read = t.mock.method(StorageManager, "getWallet");

    try {
        assert.equal(client.closeWallet(wallet.getId()), undefined);
        assert.equal(client.isWalletOpen(wallet.getId()), false);

        const reopening: Promise<Wallet> = client.openWallet(
            wallet.getSigner().getId(),
            PASSWORD,
        );
        await waitForStep(openingStarted.promise, reopening);
        await setImmediate();

        const readsBeforeRelease: number = read.mock.callCount();

        releaseOperation();
        const reopened: Wallet = await reopening;

        assert.equal(readsBeforeRelease, expectedReads);
        assert.notEqual(reopened.getId(), wallet.getId());

        return reopened;
    } finally {
        releaseOperation();
    }
};

test("a zero autoLockMs makes the client require a password for every signature", async () => {
    const client: Client = await createClient(0);
    const wallet: Wallet = await createWallet(client);

    await assert.rejects(
        () => client.unlockWallet(wallet.getId(), PASSWORD),
        /Session policy requires a password for every signature/,
    );

    assert.equal(wallet.isUnlocked(), false);

    await client.clearPersistence();
    await client.close();
});

test("a negative autoLockMs opens a wallet without holding a signing session", async () => {
    const client: Client = await createClient(-1);
    const signerId: string = (await createWallet(client)).getSigner().getId();

    client.closeAllWallets();

    const openedWallet: Wallet = await client.openWallet(signerId, PASSWORD);

    assert.equal(openedWallet.isUnlocked(), false);

    await assert.rejects(
        () => client.unlockWallet(openedWallet.getId(), PASSWORD),
        /Session policy requires a password for every signature/,
    );

    await client.clearPersistence();
    await client.close();
});

test("a zero autoLockMs overrides an explicit once-per-session password policy", async () => {
    const client: Client = await createClient(
        0,
        RequirePassword.ONCE_PER_SESSION,
    );
    const wallet: Wallet = await createWallet(client);

    await assert.rejects(
        () => client.unlockWallet(wallet.getId(), PASSWORD),
        /Session policy requires a password for every signature/,
    );

    assert.equal(wallet.isUnlocked(), false);

    await client.clearPersistence();
    await client.close();
});

test("unhide should not repopulate the insensitive cache during clearPersistence", async (t) => {
    const client: Client = await createClient(0, undefined, true);

    t.after(() => client.close());

    const wallet: Wallet = await client.createHDWallet(
        { mnemonic: client.generateMnemonic(), accountName: "Main" },
        PASSWORD,
    );

    const walletId: string = wallet.getId();
    const { accountId } = await client.deriveAccount(
        walletId,
        "Account 1",
        PASSWORD,
    );

    await client.hideAccount(walletId, accountId);

    let releaseWrite!: () => void;

    const pendingWrite: Promise<void> = new Promise<void>((resolve) => {
        releaseWrite = resolve;
    });
    const writeStarted = Promise.withResolvers<void>();

    const updateAccount = StorageManager.updateAccount;
    const write = t.mock.method(
        StorageManager,
        "updateAccount",
        async (...args: Parameters<typeof updateAccount>) => {
            writeStarted.resolve();
            await pendingWrite;
            await updateAccount(...args);
        },
    );
    const saveCache = t.mock.method(InsensitiveCacheStorageManager, "save");

    const unhiding: Promise<void> = assert.rejects(
        client.unhideAccount(walletId, accountId),
        WalletOperationCancelledError,
    );
    await waitForStep(writeStarted.promise, unhiding);
    const clearing: Promise<void> = client.clearPersistence();

    releaseWrite();

    await Promise.all([clearing, unhiding]);

    assert.equal(write.mock.callCount(), 1);
    assert.equal(saveCache.mock.callCount(), 0);
    assert.deepEqual(await client.getInsensitiveAccountsData(), []);
});

for (const hidden of [true, false]) {
    test(`reopening waits for an in-flight ${hidden ? "hide" : "unhide"} write`, async (t) => {
        const client: Client = await createClient(0, undefined, true);
        t.after(async () => {
            await client.clearPersistence();
            await client.close();
        });

        const wallet: Wallet = await client.createHDWallet(
            { mnemonic: client.generateMnemonic(), accountName: "Main" },
            PASSWORD,
        );
        const walletId: string = wallet.getId();
        const { accountId } = await client.deriveAccount(
            walletId,
            "Account 1",
            PASSWORD,
        );

        if (!hidden) {
            await client.hideAccount(walletId, accountId);
        }

        const write = holdStorageWrite(t, "updateAccount");

        const updating: Promise<Account> = hidden
            ? client.hideAccount(walletId, accountId)
            : client.unhideAccount(walletId, accountId);
        await waitForStep(write.started, updating);

        const [reopened] = await Promise.all([
            reopenDuringOperation(t, client, wallet, write.release, 0),
            updating,
        ]);

        assert.equal(
            (await StorageManager.getAccount(accountId)).hidden,
            hidden,
        );
        assert.equal(reopened.getAccountsMap().has(accountId), !hidden);
        assert.equal(
            reopened.getHiddenAccounts().some(
                (account: Account) => account.getId() === accountId,
            ),
            hidden,
        );
        assert.equal(
            (await client.getInsensitiveAccountsData()).some(
                (account) => account.id === accountId,
            ),
            !hidden,
        );
    });
}

test("reopening waits for the visibility cache update after an account write", async (t) => {
    const client: Client = await createClient(0, undefined, true);
    t.after(async () => {
        await client.clearPersistence();
        await client.close();
    });

    const wallet: Wallet = await client.createHDWallet(
        { mnemonic: client.generateMnemonic(), accountName: "Main" },
        PASSWORD,
    );
    const { accountId } = await client.deriveAccount(
        wallet.getId(),
        "Second",
        PASSWORD,
    );
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const deleteCache = InsensitiveCacheStorageManager.delete;
    t.mock.method(
        InsensitiveCacheStorageManager,
        "delete",
        async (...args: Parameters<typeof deleteCache>) => {
            started.resolve();
            await release.promise;
            await deleteCache(...args);
        },
        { times: 1 },
    );

    const hiding: Promise<Account> = client.hideAccount(wallet.getId(), accountId);
    await waitForStep(started.promise, hiding);

    const [reopened] = await Promise.all([
        reopenDuringOperation(t, client, wallet, release.resolve, 0),
        hiding,
    ]);

    assert.equal(reopened.getHiddenAccounts()[0].getId(), accountId);

    await client.unhideAccount(reopened.getId(), accountId);

    assert.equal(reopened.getAccountsMap().has(accountId), true);
    assert.equal(
        (await client.getInsensitiveAccountsData()).some(
            (account) => account.id === accountId,
        ),
        true,
    );
});

test("reopening waits for an in-flight rename write", async (t) => {
    const client: Client = await createClient(0);
    t.after(async () => {
        await client.clearPersistence();
        await client.close();
    });

    const wallet: Wallet = await createWallet(client);
    const accountId: string = wallet.getAccounts()[0].getId();
    const write = holdStorageWrite(t, "updateAccount");

    const renaming: Promise<void> = client.renameAccount(
        wallet.getId(),
        accountId,
        "Renamed",
    );
    await waitForStep(write.started, renaming);

    const [reopened] = await Promise.all([
        reopenDuringOperation(t, client, wallet, write.release, 0),
        renaming,
    ]);

    assert.equal(reopened.getAccount(accountId).getName(), "Renamed");
    assert.equal((await StorageManager.getAccount(accountId)).name, "Renamed");
});

test("reopening waits for an in-flight derivation write", async (t) => {
    const client: Client = await createClient(0);
    t.after(async () => {
        await client.clearPersistence();
        await client.close();
    });

    const wallet: Wallet = await client.createHDWallet(
        { mnemonic: client.generateMnemonic(), accountName: "Main" },
        PASSWORD,
    );
    const signerId: string = wallet.getSigner().getId();
    const write = holdStorageWrite(t, "saveAccount");

    const deriving = client.deriveAccount(wallet.getId(), "Account 1", PASSWORD);
    await waitForStep(write.started, deriving);

    assert.equal(wallet.getAccounts().length, 1);
    assert.equal(wallet.getNextDerivationIndex(), 2);
    assert.equal(
        (await StorageManager.getSigner(signerId)).nextDerivationIndex,
        2,
    );

    const [reopened, { accountId }] = await Promise.all([
        reopenDuringOperation(t, client, wallet, write.release, 0),
        deriving,
    ]);

    assert.equal(reopened.getAccount(accountId).getName(), "Account 1");
    assert.equal((await StorageManager.getAccount(accountId)).name, "Account 1");
    assert.equal(reopened.getNextDerivationIndex(), 2);
});

test("closing a wallet cancels derivation before the account is saved", async (t) => {
    const client: Client = await createClient(0, undefined, true);
    t.after(async () => {
        await client.clearPersistence();
        await client.close();
    });

    const wallet: Wallet = await client.createHDWallet(
        { mnemonic: client.generateMnemonic(), accountName: "Main" },
        PASSWORD,
    );
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const derive = wallet.deriveAccount.bind(wallet);
    t.mock.method(
        wallet,
        "deriveAccount",
        async (...args: Parameters<typeof derive>) => {
            started.resolve();
            await release.promise;

            return derive(...args);
        },
        { times: 1 },
    );
    const write = t.mock.method(StorageManager, "saveAccount");
    const saveCache = t.mock.method(InsensitiveCacheStorageManager, "save");

    const deriving: Promise<void> = assert.rejects(
        client.deriveAccount(wallet.getId(), "Cancelled", PASSWORD),
        (error: unknown) =>
            error instanceof WalletOperationCancelledError &&
            error.signerId === wallet.getSigner().getId(),
    );
    await waitForStep(started.promise, deriving);

    const [reopened] = await Promise.all([
        reopenDuringOperation(t, client, wallet, release.resolve, 0),
        deriving,
    ]);

    assert.equal(write.mock.callCount(), 0);
    assert.equal(saveCache.mock.callCount(), 0);
    assert.equal(reopened.getAccounts().length, 1);
    assert.equal(reopened.getNextDerivationIndex(), 1);
    assert.equal(wallet.getAccounts().length, 1);
    assert.equal(wallet.getNextDerivationIndex(), 1);
    assert.equal(
        (await StorageManager.getAccountsBySignerId(
            wallet.getSigner().getId(),
        )).length,
        1,
    );

    const { account } = await client.deriveAccount(
        reopened.getId(),
        "Retried",
        PASSWORD,
    );

    assert.equal(account.getIndex(), 1);
});

test("closing during derivation counter reservation keeps the index reserved without saving the account", async (t) => {
    const client: Client = await createClient(0);
    t.after(async () => {
        await client.clearPersistence();
        await client.close();
    });

    const wallet: Wallet = await client.createHDWallet(
        { mnemonic: client.generateMnemonic(), accountName: "Main" },
        PASSWORD,
    );
    const signerId: string = wallet.getSigner().getId();
    const write = holdStorageWrite(t, "updateSigner");
    const saveAccount = t.mock.method(StorageManager, "saveAccount");

    const deriving: Promise<void> = assert.rejects(
        client.deriveAccount(wallet.getId(), "Cancelled", PASSWORD),
        (error: unknown) =>
            error instanceof WalletOperationCancelledError &&
            error.signerId === signerId,
    );
    await waitForStep(write.started, deriving);

    const [reopened] = await Promise.all([
        reopenDuringOperation(t, client, wallet, write.release, 0),
        deriving,
    ]);

    assert.equal(saveAccount.mock.callCount(), 0);
    assert.equal(wallet.getAccounts().length, 1);
    assert.equal(reopened.getAccounts().length, 1);
    assert.equal(reopened.getNextDerivationIndex(), 2);
    assert.equal(
        (await StorageManager.getSigner(signerId)).nextDerivationIndex,
        2,
    );

    const { account } = await client.deriveAccount(
        reopened.getId(),
        "Retried",
        PASSWORD,
    );

    assert.equal(account.getIndex(), 2);
});

test("reopening waits for an in-flight account removal", async (t) => {
    const client: Client = await createClient(0, undefined, true);
    t.after(async () => {
        await client.clearPersistence();
        await client.close();
    });

    const wallet: Wallet = await client.createHDWallet(
        { mnemonic: client.generateMnemonic(), accountName: "Main" },
        PASSWORD,
    );
    const { accountId } = await client.deriveAccount(
        wallet.getId(),
        "Second",
        PASSWORD,
    );
    const write = holdStorageWrite(t, "deleteAccount");

    const removing: Promise<Account> = client.removeAccount(
        wallet.getId(),
        accountId,
    );
    await waitForStep(write.started, removing);

    assert.equal(wallet.getAccounts().length, 2);
    assert.equal(wallet.getAccount(accountId).getName(), "Second");
    await assert.rejects(
        () => wallet.runAccountOperation(accountId, async () => undefined),
        AccountBusyError,
    );

    const [reopened] = await Promise.all([
        reopenDuringOperation(t, client, wallet, write.release, 0),
        removing,
    ]);

    assert.equal(reopened.getAccounts().length, 1);
    assert.equal(reopened.getAccountsMap().has(accountId), false);
    assert.equal(reopened.getNextDerivationIndex(), 2);
    assert.equal(
        (await StorageManager.getAccountsBySignerId(
            wallet.getSigner().getId(),
        )).length,
        1,
    );
    assert.equal(
        (await client.getInsensitiveAccountsData()).some(
            (account) => account.id === accountId,
        ),
        false,
    );
});

test("reopening waits for an in-flight keyfile accounts import", async (t) => {
    const client: Client = await createClient(0, undefined, true);
    t.after(async () => {
        await client.clearPersistence();
        await client.close();
    });

    const wallet: Wallet = await client.createHDWallet(
        { mnemonic: client.generateMnemonic(), accountName: "Main" },
        PASSWORD,
    );
    const { accountId } = await client.deriveAccount(
        wallet.getId(),
        "Second",
        PASSWORD,
    );
    const keyfile: IWalletKeyfile = await client.exportWalletKeyfile(
        wallet.getId(),
        PASSWORD,
    );
    await client.removeAccount(wallet.getId(), accountId);

    const write = holdStorageWrite(t, "saveAccounts");
    const importing = client.importKeyfileAccounts(keyfile, PASSWORD, {
        accountIndexes: [1],
    });
    await waitForStep(write.started, importing);

    const [reopened, { importedAccountIds }] = await Promise.all([
        reopenDuringOperation(t, client, wallet, write.release, 0),
        importing,
    ]);

    assert.equal(importedAccountIds.length, 1);
    assert.equal(reopened.getAccounts().length, 2);
    assert.equal(reopened.getAccount(importedAccountIds[0]).getName(), "Second");
    assert.equal(
        (await StorageManager.getAccount(importedAccountIds[0])).index,
        1,
    );
    assert.equal(
        (await client.getInsensitiveAccountsData()).some(
            (account) => account.id === importedAccountIds[0],
        ),
        true,
    );
});

test("reopening restores persisted account data after a rejected write", async (t) => {
    const client: Client = await createClient(0);
    t.after(async () => {
        await client.clearPersistence();
        await client.close();
    });

    const wallet: Wallet = await createWallet(client);
    const accountId: string = wallet.getAccounts()[0].getId();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const error = new Error("Account write rejected");
    t.mock.method(
        StorageManager,
        "updateAccount",
        async () => {
            started.resolve();
            await release.promise;

            throw error;
        },
        { times: 1 },
    );

    const renaming: Promise<void> = assert.rejects(
        client.renameAccount(wallet.getId(), accountId, "Rejected"),
        (reason: unknown) => reason === error,
    );
    await waitForStep(started.promise, renaming);

    const [reopened] = await Promise.all([
        reopenDuringOperation(t, client, wallet, release.resolve, 0),
        renaming,
    ]);

    assert.equal(reopened.getAccount(accountId).getName(), "Main");
    assert.equal((await StorageManager.getAccount(accountId)).name, "Main");

    await client.renameAccount(reopened.getId(), accountId, "Retried");

    assert.equal(reopened.getAccount(accountId).getName(), "Retried");
    assert.equal((await StorageManager.getAccount(accountId)).name, "Retried");
});

test("an in-flight account write does not delay opening another wallet", async (t) => {
    const client: Client = await createClient(0);
    t.after(async () => {
        await client.clearPersistence();
        await client.close();
    });

    const firstWallet: Wallet = await createWallet(client);
    const otherWallet: Wallet = await createWallet(client);
    const accountId: string = firstWallet.getAccounts()[0].getId();
    const write = holdStorageWrite(t, "updateAccount");

    const renaming: Promise<void> = client.renameAccount(
        firstWallet.getId(),
        accountId,
        "Renamed",
    );
    await waitForStep(write.started, renaming);

    const [reopened] = await Promise.all([
        reopenDuringOperation(t, client, otherWallet, write.release, 1),
        renaming,
    ]);

    assert.equal(reopened.getSigner().getId(), otherWallet.getSigner().getId());
    assert.equal(firstWallet.getAccount(accountId).getName(), "Renamed");
});
