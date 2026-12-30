import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";

import { DEFAULT_DRAIN_TIMEOUT_MS, RequirePassword } from "@config/index";
import Account from "@domains/Account";
import Client from "@domains/Client";
import {
    AccountBusyError,
    StorageBusyError,
    UnknownAccountError,
    WalletOperationCancelledError,
} from "@domains/CustomError";
import Wallet from "@domains/Wallet";
import { NodeApiProfile } from "@domains/NodeApiProfile";
import { NetworkName, TNetworksConfig } from "@domains/Network";
import { InsensitiveCacheStorageRepository } from "@domains/InsensitiveCacheStorageRepository";
import KeysManager from "@services/KeysManager";
import InsensitiveCacheStorageManager from "@services/InsensitiveCacheStorageManager";
import InsensitiveCacheStorageSerializer from "@services/InsensitiveCacheStorageSerializer";
import StorageManager from "@services/StorageManager";
import { IWalletKeyfile } from "@services/ExportKeyfileService";
import WalletManager from "@services/WalletManager";

import { createTestSignal } from "../utils/test-signal";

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
    const started = createTestSignal();
    const release = createTestSignal();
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

const holdCacheSave = (t: TestContext) => {
    const started = createTestSignal();
    const release = createTestSignal();
    const repository = InsensitiveCacheStorageRepository.getInstance();
    const save = repository.saveRecord.bind(repository);
    t.mock.method(
        repository,
        "saveRecord",
        async (...args: Parameters<typeof save>) => {
            started.resolve();
            await release.promise;
            await save(...args);
        },
        { times: 1 },
    );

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

const assertClearPersistenceBusy = async (
    t: TestContext,
    client: Client,
): Promise<void> => {
    const clear = t.mock.method(StorageManager, "clear");
    t.mock.timers.enable({ apis: ["setTimeout"] });

    try {
        const clearing = assert.rejects(
            () => client.clearPersistence(),
            StorageBusyError,
        );
        t.mock.timers.tick(DEFAULT_DRAIN_TIMEOUT_MS);

        await clearing;
        assert.equal(clear.mock.callCount(), 0);
    } finally {
        t.mock.timers.reset();
        clear.mock.restore();
    }
};

const reopenDuringOperation = async (
    t: TestContext,
    client: Client,
    wallet: Wallet,
    releaseOperation: () => void,
    expectedReads: number,
): Promise<Wallet> => {
    const manager = client.getWalletManager();
    const open = manager.open.bind(manager);
    const openingStarted = createTestSignal();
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

test("reading the insensitive cache restores a missing wallet account after a failed cache write", async (t) => {
    const client: Client = await createClient(0, undefined, true);
    t.after(async () => {
        await client.clearPersistence();
        await client.close();
    });

    t.mock.method(
        InsensitiveCacheStorageRepository.getInstance(),
        "saveRecord",
        async () => {
            throw new Error("Cache write rejected");
        },
        { times: 1 },
    );

    const wallet: Wallet = await createWallet(client);
    const account: Account = wallet.getAccounts()[0];

    assert.equal(
        (await StorageManager.getAccount(account.getId())).id,
        account.getId(),
    );
    assert.equal(
        await InsensitiveCacheStorageManager.get(account.getId()),
        null,
    );

    const records = await client.getInsensitiveAccountsData();
    const record = records.find((item) => item.id === account.getId());
    const expected = InsensitiveCacheStorageSerializer.serialize(account);

    assert.equal(record?.address, expected.address);
    assert.equal(record?.publicKey, expected.publicKey);
    assert.ok(await InsensitiveCacheStorageManager.get(account.getId()));
});

test("opening a wallet restores missing cache records and corrects outdated account data", async (t) => {
    const client: Client = await createClient(0, undefined, true);
    t.after(async () => {
        await client.clearPersistence();
        await client.close();
    });

    const wallet: Wallet = await client.createHDWallet(
        { mnemonic: client.generateMnemonic(), accountName: "Main" },
        PASSWORD,
    );
    const root: Account = wallet.getAccounts()[0];

    t.mock.method(
        InsensitiveCacheStorageRepository.getInstance(),
        "saveRecord",
        async () => {
            throw new Error("Cache write rejected");
        },
        { times: 1 },
    );

    const { account } = await client.deriveAccount(
        wallet.getId(),
        "Second",
        PASSWORD,
    );

    assert.equal(
        await InsensitiveCacheStorageManager.get(account.getId()),
        null,
    );
    assert.equal(
        (await StorageManager.getAccount(account.getId())).name,
        "Second",
    );

    const expected = InsensitiveCacheStorageSerializer.serialize(account);
    const rootRecord = InsensitiveCacheStorageSerializer.serialize(root);

    await InsensitiveCacheStorageManager.update(root.getId(), {
        address: expected.address,
        publicKey: expected.publicKey,
    });
    client.closeWallet(wallet.getId());

    const reopened: Wallet = await client.openWallet(
        wallet.getSigner().getId(),
        PASSWORD,
    );
    const recovered = await InsensitiveCacheStorageManager.get(account.getId());
    const recoveredRoot = await InsensitiveCacheStorageManager.get(root.getId());

    assert.equal(recovered?.address, expected.address);
    assert.equal(recovered?.publicKey, expected.publicKey);
    assert.equal(recoveredRoot?.address, rootRecord.address);
    assert.equal(recoveredRoot?.publicKey, rootRecord.publicKey);

    const repository = InsensitiveCacheStorageRepository.getInstance();
    const save = t.mock.method(repository, "saveRecord");
    const update = t.mock.method(repository, "updateRecord");
    const remove = t.mock.method(repository, "deleteRecord");

    assert.equal(
        (await client.getInsensitiveAccountsData()).length,
        reopened.getAccounts().length,
    );
    assert.equal(save.mock.callCount(), 0);
    assert.equal(update.mock.callCount(), 0);
    assert.equal(remove.mock.callCount(), 0);
});

test("the first cache read after restart recovers stale records", async (t) => {
    let client: Client = await createClient(0, undefined, true);
    t.after(async () => {
        await client.clearPersistence();
        await client.close();
    });

    const wallet: Wallet = await client.createHDWallet(
        { mnemonic: client.generateMnemonic(), accountName: "Main" },
        PASSWORD,
    );
    const root: Account = wallet.getAccounts()[0];
    const { account, accountId } = await client.deriveAccount(
        wallet.getId(),
        "Second",
        PASSWORD,
    );
    const signerId: string = wallet.getSigner().getId();
    await client.close();

    client = await createClient(0);
    const reopened: Wallet = await client.openWallet(signerId, PASSWORD);

    await client.hideAccount(reopened.getId(), accountId);
    await InsensitiveCacheStorageManager.update(root.getId(), {
        address: account.getAddress(),
    });

    assert.throws(
        () => client.getInsensitiveAccountsData(),
        /storage flag inactive/,
    );
    assert.ok(await InsensitiveCacheStorageManager.get(accountId));

    await client.close();
    client = await createClient(0, undefined, true);

    assert.ok(await InsensitiveCacheStorageManager.get(accountId));
    assert.equal(
        (await InsensitiveCacheStorageManager.get(root.getId()))?.address,
        account.getAddress(),
    );

    const records = await client.getInsensitiveAccountsData();

    assert.deepEqual(records.map((record) => record.id), [root.getId()]);
    assert.equal(await InsensitiveCacheStorageManager.get(accountId), null);
    assert.equal(
        (await InsensitiveCacheStorageManager.get(root.getId()))?.address,
        root.getAddress(),
    );
});

test("opening a wallet restores an account imported while closed after a failed cache write", async (t) => {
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
    client.closeWallet(wallet.getId());

    t.mock.method(
        InsensitiveCacheStorageRepository.getInstance(),
        "saveRecord",
        async () => {
            throw new Error("Cache write rejected");
        },
        { times: 1 },
    );

    const { signerId, importedAccountIds } = await client.importKeyfileAccounts(
        keyfile,
        PASSWORD,
        { accountIndexes: [1] },
    );
    const importedId: string = importedAccountIds[0];

    assert.equal(
        (await StorageManager.getAccount(importedId)).signerId,
        signerId,
    );
    assert.equal(await InsensitiveCacheStorageManager.get(importedId), null);
    assert.equal(
        (await client.getInsensitiveAccountsData()).some(
            (record) => record.id === importedId,
        ),
        false,
    );

    const reopened: Wallet = await client.openWallet(signerId, PASSWORD);
    const expected = InsensitiveCacheStorageSerializer.serialize(
        reopened.getAccount(importedId),
    );
    const record = await InsensitiveCacheStorageManager.get(importedId);

    assert.equal(record?.address, expected.address);
    assert.equal(record?.publicKey, expected.publicKey);
});

test("unhide accepts the correct cache record left by a failed hide cache deletion", async (t) => {
    const client: Client = await createClient(0, undefined, true);
    t.after(async () => {
        await client.clearPersistence();
        await client.close();
    });

    const wallet: Wallet = await client.createHDWallet(
        { mnemonic: client.generateMnemonic(), accountName: "Main" },
        PASSWORD,
    );
    const { account, accountId } = await client.deriveAccount(
        wallet.getId(),
        "Second",
        PASSWORD,
    );
    const original = await InsensitiveCacheStorageManager.get(accountId);

    t.mock.method(
        InsensitiveCacheStorageRepository.getInstance(),
        "deleteRecord",
        async () => {
            throw new Error("Cache deletion rejected");
        },
        { times: 1 },
    );

    const hidden: Account = await client.hideAccount(wallet.getId(), accountId);

    assert.equal(hidden, account);
    assert.equal((await StorageManager.getAccount(accountId)).hidden, true);
    assert.deepEqual(
        await InsensitiveCacheStorageManager.get(accountId),
        original,
    );

    const repository = InsensitiveCacheStorageRepository.getInstance();
    const save = t.mock.method(repository, "saveRecord");
    const update = t.mock.method(repository, "updateRecord");

    const unhidden: Account = await client.unhideAccount(
        wallet.getId(),
        accountId,
    );

    assert.equal(unhidden, account);
    assert.equal((await StorageManager.getAccount(accountId)).hidden, false);
    assert.deepEqual(
        await InsensitiveCacheStorageManager.get(accountId),
        original,
    );
    assert.equal(save.mock.callCount(), 0);
    assert.equal(update.mock.callCount(), 0);
});

for (const hidden of [true, false]) {
    const operation = hidden ? "hideAccount" : "unhideAccount";

    test(`repeating ${operation} repairs the cache without rewriting visibility`, async (t) => {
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
        const { account, accountId } = await client.deriveAccount(
            walletId,
            "Second",
            PASSWORD,
        );

        if (!hidden) {
            await assert.rejects(
                client.unhideAccount(walletId, accountId),
                UnknownAccountError,
            );
            await client.hideAccount(walletId, accountId);
        }

        const update = t.mock.method(StorageManager, "updateAccount");
        t.mock.method(
            InsensitiveCacheStorageRepository.getInstance(),
            hidden ? "deleteRecord" : "saveRecord",
            async () => {
                throw new Error("Cache update rejected");
            },
            { times: 1 },
        );

        const updated: Account = await client[operation](walletId, accountId);
        const staleRecord = await InsensitiveCacheStorageManager.get(accountId);

        assert.equal(updated, account);
        assert.equal(account.isHidden(), hidden);
        assert.equal(
            (await StorageManager.getAccount(accountId)).hidden,
            hidden,
        );
        assert.equal(staleRecord !== null, hidden);

        const retried: Account = await client[operation](walletId, accountId);
        const recoveredRecord =
            await InsensitiveCacheStorageManager.get(accountId);

        assert.equal(retried, account);
        assert.equal(recoveredRecord === null, hidden);
        if (recoveredRecord) {
            const expected = InsensitiveCacheStorageSerializer.serialize(account);

            assert.equal(recoveredRecord.address, expected.address);
            assert.equal(recoveredRecord.publicKey, expected.publicKey);
        }

        assert.equal(update.mock.callCount(), 1);
        assert.deepEqual(update.mock.calls[0].arguments, [
            accountId,
            { hidden },
        ]);
    });
}

test("reading the insensitive cache excludes removed accounts even when cache deletion fails again", async (t) => {
    const client: Client = await createClient(0, undefined, true);
    t.after(async () => {
        await client.clearPersistence();
        await client.close();
    });

    const wallet: Wallet = await client.createHDWallet(
        { mnemonic: client.generateMnemonic(), accountName: "Main" },
        PASSWORD,
    );
    const { account, accountId } = await client.deriveAccount(
        wallet.getId(),
        "Second",
        PASSWORD,
    );

    t.mock.method(
        InsensitiveCacheStorageRepository.getInstance(),
        "deleteRecord",
        async () => {
            throw new Error("Cache deletion rejected");
        },
        { times: 2 },
    );

    const removed: Account = await client.removeAccount(
        wallet.getId(),
        accountId,
    );

    assert.equal(removed, account);
    assert.ok(await InsensitiveCacheStorageManager.get(accountId));

    const records = await client.getInsensitiveAccountsData();

    assert.equal(records.some((record) => record.id === accountId), false);
    assert.ok(await InsensitiveCacheStorageManager.get(accountId));

    await client.getInsensitiveAccountsData();

    assert.equal(await InsensitiveCacheStorageManager.get(accountId), null);
});

test("wallet removal clears cached hidden accounts and continues after a cache deletion fails", async (t) => {
    const client: Client = await createClient(0, undefined, true);
    t.after(async () => {
        await client.clearPersistence();
        await client.close();
    });

    const wallet: Wallet = await client.createHDWallet(
        { mnemonic: client.generateMnemonic(), accountName: "Main" },
        PASSWORD,
    );
    const { account, accountId } = await client.deriveAccount(
        wallet.getId(),
        "Second",
        PASSWORD,
    );
    await client.hideAccount(wallet.getId(), accountId);
    await InsensitiveCacheStorageManager.save(
        InsensitiveCacheStorageSerializer.serialize(account),
    );

    t.mock.method(
        InsensitiveCacheStorageRepository.getInstance(),
        "deleteRecord",
        async () => {
            throw new Error("Cache deletion rejected");
        },
        { times: 1 },
    );

    const removedWallet: Wallet = await client.removeWallet(wallet.getId());

    assert.equal(removedWallet, wallet);
    assert.deepEqual(await StorageManager.getAccounts(), []);
    assert.equal((await InsensitiveCacheStorageManager.getAll()).length, 1);

    assert.deepEqual(await client.getInsensitiveAccountsData(), []);
    assert.deepEqual(await InsensitiveCacheStorageManager.getAll(), []);
});

test("clearing the cache waits for an in-flight recovery write", async (t) => {
    const client: Client = await createClient(0, undefined, true);
    t.after(async () => {
        await client.clearPersistence();
        await client.close();
    });

    const write = holdCacheSave(t);
    const clear = t.mock.method(
        InsensitiveCacheStorageRepository.getInstance(),
        "clear",
    );
    const creating: Promise<Wallet> = createWallet(client);
    let clearing: Promise<void>;

    try {
        await waitForStep(write.started, creating);
        clearing = InsensitiveCacheStorageManager.clear();
        await setImmediate();

        assert.equal(clear.mock.callCount(), 0);
    } finally {
        write.release();
    }

    await Promise.all([clearing, creating]);

    assert.equal(clear.mock.callCount(), 1);
    assert.deepEqual(await InsensitiveCacheStorageManager.getAll(), []);
});

test("clearPersistence can retry after a new wallet's in-flight cache write", async (t) => {
    const client: Client = await createClient(0, undefined, true);
    t.after(() => client.close());

    const write = holdCacheSave(t);
    const creating: Promise<void> = assert.rejects(
        createWallet(client),
        WalletOperationCancelledError,
    );

    try {
        await waitForStep(write.started, creating);
        await assertClearPersistenceBusy(t, client);
    } finally {
        write.release();
        await creating;
    }

    await client.clearPersistence();

    assert.deepEqual(await StorageManager.getAccounts(), []);
    assert.deepEqual(await InsensitiveCacheStorageManager.getAll(), []);
});

test("unhide does not repopulate the insensitive cache after clearPersistence cancels it", async (t) => {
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

    const { promise: writeStarted, resolve: signalWriteStarted } =
        createTestSignal();
    const { promise: pendingWrite, resolve: releaseWrite } = createTestSignal();

    const updateAccount = StorageManager.updateAccount;
    const write = t.mock.method(
        StorageManager,
        "updateAccount",
        async (...args: Parameters<typeof updateAccount>) => {
            signalWriteStarted();
            await pendingWrite;
            await updateAccount(...args);
        },
    );
    const saveCache = t.mock.method(
        InsensitiveCacheStorageRepository.getInstance(),
        "saveRecord",
    );

    const unhiding: Promise<void> = assert.rejects(
        client.unhideAccount(walletId, accountId),
        WalletOperationCancelledError,
    );

    try {
        await waitForStep(writeStarted, unhiding);
        await assertClearPersistenceBusy(t, client);
    } finally {
        releaseWrite();
        await unhiding;
    }

    assert.equal(write.mock.callCount(), 1);
    assert.equal(saveCache.mock.callCount(), 0);
    await client.clearPersistence();
    assert.deepEqual(await StorageManager.getAccounts(), []);
    assert.deepEqual(await InsensitiveCacheStorageManager.getAll(), []);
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
    const started = createTestSignal();
    const release = createTestSignal();
    const repository = InsensitiveCacheStorageRepository.getInstance();
    const deleteCache = repository.deleteRecord.bind(repository);
    t.mock.method(
        repository,
        "deleteRecord",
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
    const started = createTestSignal();
    const release = createTestSignal();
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
    const saveCache = t.mock.method(
        InsensitiveCacheStorageRepository.getInstance(),
        "saveRecord",
    );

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
    const started = createTestSignal();
    const release = createTestSignal();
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
