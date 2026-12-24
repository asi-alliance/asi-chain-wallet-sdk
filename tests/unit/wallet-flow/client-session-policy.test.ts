import test from "node:test";
import assert from "node:assert/strict";

import { RequirePassword } from "@config/index";
import Client from "@domains/Client";
import { WalletOperationCancelledError } from "@domains/CustomError";
import Wallet from "@domains/Wallet";
import { NodeApiProfile } from "@domains/NodeApiProfile";
import { NetworkName, TNetworksConfig } from "@domains/Network";
import KeysManager from "@services/KeysManager";
import InsensitiveCacheStorageManager from "@services/InsensitiveCacheStorageManager";
import StorageManager from "@services/StorageManager";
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

    const { promise: writeStarted, resolve: signalWriteStarted } =
        createTestSignal();
    const { promise: pendingWrite, resolve: releaseWrite } = createTestSignal();
    const { promise: walletsCleared, resolve: signalWalletsCleared } =
        createTestSignal();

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
    const saveCache = t.mock.method(InsensitiveCacheStorageManager, "save");

    const walletManager: WalletManager = client.getWalletManager();
    const clearWallets: () => void = walletManager.clear.bind(walletManager);

    t.mock.method(walletManager, "clear", (): void => {
        clearWallets();
        signalWalletsCleared();
    });

    const unhiding: Promise<void> = assert.rejects(
        client.unhideAccount(walletId, accountId),
        WalletOperationCancelledError,
    );
    let clearing: Promise<void> | undefined;

    try {
        await Promise.race([writeStarted, unhiding]);

        clearing = client.clearPersistence();

        await Promise.race([walletsCleared, clearing]);
    } finally {
        releaseWrite();
        await Promise.all([clearing, unhiding]);
    }

    assert.equal(write.mock.callCount(), 1);
    assert.equal(saveCache.mock.callCount(), 0);
    assert.deepEqual(await client.getInsensitiveAccountsData(), []);
});
