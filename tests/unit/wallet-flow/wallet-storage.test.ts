import test from "node:test";
import assert from "node:assert/strict";

import Wallet from "@domains/Wallet";
import SecretsProvider from "@domains/SecretsProvider";
import KeysManager from "@services/KeysManager";
import StorageManager from "@services/StorageManager";
import WalletManager, {
    IAccountMetadata,
    IWalletMetadata,
} from "@services/WalletManager";
import Account from "@domains/Account";
import { AccountsStorageRepository } from "@domains/AccountsStorageRepository";
import { SignersStorageRepository } from "@domains/SignersStorageRepository";
import Bip44Path from "@domains/Bip44Path";
import { WalletTypes } from "@domains/Signer";
import MnemonicService from "@services/Mnemonic";
import {
    LastAccountRemovalError,
    WalletActionInProgressError,
} from "@domains/CustomError";

const MNEMONIC = MnemonicService.generateMnemonic();

const PASSWORD = "12345678";

const passwordProvider = new SecretsProvider(() => ({
    password: PASSWORD,
}));

const hdSecretProvider = new SecretsProvider(() => ({
    password: PASSWORD,
    secret: { seed: MNEMONIC },
}));

const accountOptions = {
    name: "Main account",
};

const createPkProvider = (password: string) => {
    const privateKey = KeysManager.generateRandomKey();

    console.log(
        "[createPkProvider] Private key generated:",
        privateKey.toString().substring(0, 20) + "...",
    );

    return {
        provider: new SecretsProvider(() => ({
            secret: {
                privateKey,
            },
            password,
        })),
        privateKey,
    };
};

test("should save PK wallet into storage", async () => {
    console.log("\n=== SAVE PRIVATE KEY WALLET TO STORAGE ===");

    console.log("\n[1] Creating Private Key wallet...");
    const { provider, privateKey } = createPkProvider(PASSWORD);
    console.log(
        "    Private key (first 20 chars):",
        privateKey.toString().substring(0, 20) + "...",
    );
    console.log("    Password:", PASSWORD);

    console.log("\n[2] Creating wallet instance...");
    const wallet = await Wallet.createPk(accountOptions, provider);
    const signerId = wallet.getSigner().getId();
    const account = wallet.getAccounts()[0];
    console.log("    Wallet ID:", wallet.getId());
    console.log("    Wallet Type:", wallet.getType());
    console.log("    Signer ID:", signerId);
    console.log("    Account name:", account.getName());
    console.log("    Account address:", account.getAddress());

    console.log("\n[3] Saving wallet to storage...");
    await StorageManager.saveWallet({
        signerId,
        wallet,
    });
    console.log("    Wallet saved successfully");

    console.log("\n[4] Reading saved data from storage...");
    const signers = await StorageManager.getSigners();
    const accounts = await StorageManager.getAccounts();

    console.log("    Signers found:", signers.length);
    console.log("    Accounts found:", accounts.length);

    if (signers.length > 0) {
        console.log("    First signer ID:", signers[0].id);
        console.log("    First signer type:", signers[0].type);
        console.log(
            "    First signer encryptedData:",
            signers[0].encryptedData,
        );
    }

    if (accounts.length > 0) {
        console.log("    First account signerId:", accounts[0].signerId);
        console.log("    First account name:", accounts[0].name);
        console.log("    First account index:", accounts[0].index);
    }

    console.log("\n[5] Assertions:");
    console.log("    Signers count == 1:", signers.length === 1);
    assert.equal(signers.length, 1);

    console.log("    Accounts count == 1:", accounts.length === 1);
    assert.equal(accounts.length, 1);

    console.log("    Signer ID matches:", signers[0].id === signerId);
    assert.equal(signers[0].id, signerId);

    console.log(
        "    Account signerId matches:",
        accounts[0].signerId === signerId,
    );
    assert.equal(accounts[0].signerId, signerId);

    console.log(
        "    Account name matches:",
        accounts[0].name === "Main account",
    );
    assert.equal(accounts[0].name, "Main account");

    console.log("\n=== TEST PASSED ===\n");
});

test("should restore PK wallet from storage", async () => {
    console.log("\n=== RESTORE PRIVATE KEY WALLET FROM STORAGE ===");

    console.log("\n[1] Creating original Private Key wallet...");
    const { provider, privateKey } = createPkProvider(PASSWORD);
    console.log(
        "    Private key (first 20 chars):",
        privateKey.toString().substring(0, 20) + "...",
    );
    console.log("    Password:", PASSWORD);

    console.log("\n[2] Creating original wallet instance...");
    const originalWallet = await Wallet.createPk(accountOptions, provider);
    const originalSignerId = originalWallet.getSigner().getId();
    const originalAccount = originalWallet.getAccounts()[0];
    console.log("    Wallet ID:", originalWallet.getId());
    console.log("    Wallet Type:", originalWallet.getType());
    console.log("    Signer ID:", originalSignerId);
    console.log("    Account name:", originalAccount.getName());
    console.log("    Account address:", originalAccount.getAddress());

    console.log("\n[3] Saving original wallet to storage...");
    await StorageManager.saveWallet({
        signerId: originalSignerId,
        wallet: originalWallet,
    });
    console.log("    Original wallet saved successfully");

    console.log("\n[4] Reading signers from storage before restore...");
    const signersBefore = await StorageManager.getSigners();
    console.log("    Signers in storage:", signersBefore.length);
    signersBefore.forEach((s, i) => {
        console.log(`    Signer ${i + 1}: ID=${s.id}, type=${s.type}`);
    });

    console.log("\n[5] Restoring wallet from storage...");
    console.log("    Looking for signer ID:", originalSignerId);
    const restoredWallet = await StorageManager.getWallet({
        signerId: originalSignerId,
        passwordProvider,
    });
    console.log("    Wallet restored successfully");

    const restoredAccount = restoredWallet.getAccounts()[0];
    console.log("    Restored wallet ID:", restoredWallet.getId());
    console.log("    Restored wallet type:", restoredWallet.getType());
    console.log("    Restored signer ID:", restoredWallet.getSigner().getId());
    console.log("    Restored account name:", restoredAccount.getName());
    console.log("    Restored account address:", restoredAccount.getAddress());

    console.log("\n[6] Comparing original vs restored:");
    const originalAddress = originalAccount.getAddress();
    const restoredAddress = restoredAccount.getAddress();
    console.log("    Original address:", originalAddress);
    console.log("    Restored address:", restoredAddress);
    console.log("    Addresses match:", originalAddress === restoredAddress);

    console.log("\n[7] Assertions:");
    console.log(
        "    Wallet type is PRIVATE_KEY:",
        restoredWallet.getType() === WalletTypes.PRIVATE_KEY,
    );
    assert.equal(restoredWallet.getType(), WalletTypes.PRIVATE_KEY);

    console.log("    Addresses match:", restoredAddress === originalAddress);
    assert.equal(restoredAddress, originalAddress);

    console.log("\n=== TEST PASSED ===\n");
});

test("should save and restore HD wallet from storage", async () => {
    console.log("\n=== SAVE AND RESTORE HD WALLET FROM STORAGE ===");

    console.log("\n[1] Creating HD wallet...");
    console.log(
        "    Mnemonic (first 30 chars):",
        MNEMONIC.substring(0, 30) + "...",
    );
    console.log("    Password:", PASSWORD);
    console.log("    Account options:", JSON.stringify(accountOptions));

    console.log("\n[2] Creating HD wallet instance...");
    const wallet = await Wallet.createHD(
        {
            accountOptions,
            pathOptions: {
                index: 0,
            },
        },
        hdSecretProvider,
    );
    const signerId = wallet.getSigner().getId();
    const account = wallet.getAccounts()[0];
    console.log("    Wallet ID:", wallet.getId());
    console.log("    Wallet Type:", wallet.getType());
    console.log("    Signer ID:", signerId);
    console.log("    Account name:", account.getName());
    console.log("    Account address:", account.getAddress());

    console.log("\n[3] Saving HD wallet to storage...");
    await StorageManager.saveWallet({
        signerId: signerId,
        wallet: wallet,
    });
    console.log("    HD wallet saved successfully");

    console.log("\n[4] Reading signers from storage...");
    const signers = await StorageManager.getSigners();
    console.log("    Signers in storage:", signers.length);
    signers.forEach((s, i) => {
        console.log(`    Signer ${i + 1}: ID=${s.id}, type=${s.type}`);
    });

    console.log("\n[5] Restoring HD wallet from storage...");
    console.log("    Looking for signer ID:", signerId);
    const restored = await StorageManager.getWallet({
        signerId: signerId,
        passwordProvider,
    });
    console.log("    HD wallet restored successfully");

    const restoredAccount = restored.getAccounts()[0];
    console.log("    Restored wallet ID:", restored.getId());
    console.log("    Restored wallet type:", restored.getType());
    console.log("    Restored signer ID:", restored.getSigner().getId());
    console.log("    Restored account name:", restoredAccount.getName());
    console.log("    Restored account address:", restoredAccount.getAddress());

    console.log("\n[6] Comparing original vs restored:");
    const originalAddress = account.getAddress();
    const restoredAddress = restoredAccount.getAddress();
    console.log("    Original address:", originalAddress);
    console.log("    Restored address:", restoredAddress);
    console.log("    Addresses match:", originalAddress === restoredAddress);

    console.log("\n[7] Assertions:");
    console.log(
        "    Wallet type is HD:",
        restored.getType() === WalletTypes.HD,
    );
    assert.equal(restored.getType(), WalletTypes.HD);

    console.log("    Addresses match:", restoredAddress === originalAddress);
    assert.equal(restoredAddress, originalAddress);

    console.log("\n=== TEST PASSED ===\n");
});

test("should isolate accounts between different signers", async () => {
    console.log("\n=== ISOLATE ACCOUNTS BETWEEN DIFFERENT SIGNERS ===");

    console.log("\n[1] Creating PK wallet...");
    const pkProvider = createPkProvider(PASSWORD).provider;
    const wallet1 = await Wallet.createPk(accountOptions, pkProvider);
    const signerId1 = wallet1.getSigner().getId();
    const account1 = wallet1.getAccounts()[0];
    console.log("    PK Wallet signer ID:", signerId1);
    console.log("    PK Wallet account address:", account1.getAddress());

    console.log("\n[2] Creating HD wallet...");
    const wallet2 = await Wallet.createHD(
        {
            accountOptions,
            pathOptions: {
                index: 1,
            },
        },
        hdSecretProvider,
    );
    const signerId2 = wallet2.getSigner().getId();
    const account2 = wallet2.getAccounts()[0];
    console.log("    HD Wallet signer ID:", signerId2);
    console.log("    HD Wallet account address:", account2.getAddress());

    console.log("\n[3] Saving both wallets to storage...");
    await StorageManager.saveWallet({
        signerId: signerId1,
        wallet: wallet1,
    });
    console.log("    PK wallet saved");

    await StorageManager.saveWallet({
        signerId: signerId2,
        wallet: wallet2,
    });
    console.log("    HD wallet saved");

    console.log("\n[4] Reading signers from storage...");
    const signers = await StorageManager.getSigners();
    console.log("    Signers in storage:", signers.length);
    signers.forEach((s, i) => {
        console.log(`    Signer ${i + 1}: ID=${s.id}, type=${s.type}`);
    });

    console.log("\n[5] Restoring both wallets...");
    console.log("    Restoring PK wallet with signer ID:", signerId1);
    const restored1 = await StorageManager.getWallet({
        signerId: signerId1,
        passwordProvider,
    });
    const restoredAddress1 = restored1.getAccounts()[0].getAddress();
    console.log("    Restored PK address:", restoredAddress1);

    console.log("    Restoring HD wallet with signer ID:", signerId2);
    const restored2 = await StorageManager.getWallet({
        signerId: signerId2,
        passwordProvider,
    });
    const restoredAddress2 = restored2.getAccounts()[0].getAddress();
    console.log("    Restored HD address:", restoredAddress2);

    console.log("\n[6] Comparison:");
    console.log("    PK address:", restoredAddress1);
    console.log("    HD address:", restoredAddress2);
    console.log(
        "    Addresses are different:",
        restoredAddress1 !== restoredAddress2,
    );

    console.log("\n[7] Assertions:");
    console.log(
        "    Addresses are different:",
        restoredAddress1 !== restoredAddress2,
    );
    assert.notEqual(restoredAddress1, restoredAddress2);

    console.log("\n=== TEST PASSED ===\n");
});

test("should complete full wallet storage lifecycle with multiple wallet types", async () => {
    console.log("\n=== FULL WALLET STORAGE LIFECYCLE ===");

    //
    // 1. CREATE WALLETS
    //

    console.log("\n[1] Creating PK wallet...");

    const pkWallet = await Wallet.createPk(
        accountOptions,
        createPkProvider(PASSWORD).provider,
    );

    const pkSignerId = pkWallet.getSigner().getId();

    console.log("    PK signer ID:", pkSignerId);
    console.log("    PK address:", pkWallet.getAccounts()[0].getAddress());

    console.log("\n[2] Creating HD wallet...");

    const hdWallet = await Wallet.createHD(
        {
            accountOptions,
            pathOptions: {
                index: 0,
            },
        },
        hdSecretProvider,
    );

    const hdSignerId = hdWallet.getSigner().getId();

    console.log("    HD signer ID:", hdSignerId);
    console.log("    HD address:", hdWallet.getAccounts()[0].getAddress());

    console.log("\n[3] Creating HD custom path wallet...");

    const customHDWallet = await Wallet.createHD(
        {
            accountOptions,
            pathOptions: {
                customHDPath: new Bip44Path({
                    coinType: 44,
                    account: 501,
                    change: 1,
                    index: 132,
                }),
            },
        },
        hdSecretProvider,
    );

    const customHDSignerId = customHDWallet.getSigner().getId();

    console.log("    Custom HD signer ID:", customHDSignerId);

    console.log(
        "    Custom HD address:",
        customHDWallet.getAccounts()[0].getAddress(),
    );

    //
    // 2. DERIVE ADDITIONAL ACCOUNTS
    //

    console.log("\n[4] Deriving accounts for HD wallets...");

    await hdWallet.deriveAccount(
        {
            name: "HD Account 1",
        },
        passwordProvider,
    );

    await hdWallet.deriveAccount(
        {
            name: "HD Account 2",
        },
        passwordProvider,
    );

    await customHDWallet.deriveAccount(
        {
            name: "Custom HD Account 1",
        },
        passwordProvider,
    );

    await customHDWallet.deriveAccount(
        {
            name: "Custom HD Account 2",
        },
        passwordProvider,
    );

    console.log("    HD accounts:", hdWallet.getAccounts().length);

    console.log("    Custom HD accounts:", customHDWallet.getAccounts().length);

    //
    // 3. SAVE ALL WALLETS
    //

    console.log("\n[5] Saving wallets into storage...");

    await StorageManager.saveWallet({
        signerId: pkSignerId,
        wallet: pkWallet,
    });

    await StorageManager.saveWallet({
        signerId: hdSignerId,
        wallet: hdWallet,
    });

    await StorageManager.saveWallet({
        signerId: customHDSignerId,
        wallet: customHDWallet,
    });

    console.log("    All wallets saved");

    //
    // 4. SIMULATE WEBSITE RELOAD
    //

    console.log("\n[6] Reading public wallet data...");

    const publicWallets = await StorageManager.getWallets();

    console.log("    Wallets available:", publicWallets.length);

    publicWallets.forEach((wallet, index) => {
        console.log(`\n    Wallet ${index + 1}`);

        console.log("       Signer ID:", wallet.signer.id);

        console.log("       Type:", wallet.signer.type);

        console.log("       Accounts:", wallet.accounts.length);

        wallet.accounts.forEach((account) => {
            console.log("          -", account.name, "index:", account.index);
        });
    });

    //
    // 5. OPEN EACH WALLET
    //

    console.log("\n[7] Opening wallets...");

    const restoredPk = await StorageManager.getWallet({
        signerId: pkSignerId,
        passwordProvider,
    });

    const restoredHD = await StorageManager.getWallet({
        signerId: hdSignerId,
        passwordProvider,
    });

    const restoredCustomHD = await StorageManager.getWallet({
        signerId: customHDSignerId,
        passwordProvider,
    });

    console.log("\n    Restored PK accounts:", restoredPk.getAccounts().length);

    console.log("    Restored HD accounts:", restoredHD.getAccounts().length);

    console.log(
        "    Restored Custom HD accounts:",
        restoredCustomHD.getAccounts().length,
    );

    //
    // 6. VERIFY ADDRESSES
    //

    console.log("\n[8] Verifying restored addresses...");

    const originalPKAddress = pkWallet.getAccounts()[0].getAddress();

    const restoredPKAddress = restoredPk.getAccounts()[0].getAddress();

    const originalHDAddress = hdWallet.getAccounts()[0].getAddress();

    const restoredHDAddress = restoredHD.getAccounts()[0].getAddress();

    const originalCustomAddress = customHDWallet.getAccounts()[0].getAddress();

    const restoredCustomAddress =
        restoredCustomHD.getAccounts()[0].getAddress();

    console.log("    PK:", originalPKAddress === restoredPKAddress);

    console.log("    HD:", originalHDAddress === restoredHDAddress);

    console.log(
        "    Custom HD:",
        originalCustomAddress === restoredCustomAddress,
    );

    //
    // ASSERTIONS
    //

    console.log("\n[9] Assertions");

    assert.equal(publicWallets.length, 3);

    assert.equal(restoredPk.getType(), WalletTypes.PRIVATE_KEY);

    assert.equal(restoredHD.getType(), WalletTypes.HD);

    assert.equal(restoredCustomHD.getType(), WalletTypes.HD);

    assert.equal(restoredPKAddress, originalPKAddress);

    assert.equal(restoredHDAddress, originalHDAddress);

    assert.equal(restoredCustomAddress, originalCustomAddress);

    assert.equal(restoredHD.getAccounts().length, 3);

    assert.equal(restoredCustomHD.getAccounts().length, 3);

    console.log("\n=== TEST PASSED ===\n");
});

const getAccountIndexes = (accounts: Account[]): (number | null)[] =>
    accounts.map((account: Account) => account.getIndex());

const getMetadataIndexes = (
    accounts: IAccountMetadata[] | undefined,
): (number | null)[] | undefined =>
    accounts?.map((account: IAccountMetadata) => account.index);

const getWalletMetadata = async (
    walletManager: WalletManager,
    signerId: string,
): Promise<IWalletMetadata | undefined> =>
    (await walletManager.getPublicWalletsMetadata()).find(
        (metadata: IWalletMetadata) => metadata.signerId === signerId,
    );

const assertStoredNextDerivationIndex = async (
    signerId: string,
    expected: number,
): Promise<void> => {
    assert.equal(
        (await StorageManager.getSigner(signerId)).nextDerivationIndex,
        expected,
    );
};

test("HD derivation indexes remain reserved after account removal and reopen", async () => {
    const walletManager = new WalletManager();
    const wallet: Wallet = await walletManager.createHD(
        { accountName: "Main account", index: 9 },
        hdSecretProvider,
    );
    const signerId: string = wallet.getSigner().getId();

    await assertStoredNextDerivationIndex(signerId, 10);

    const { account: highest, accountId } = await walletManager.deriveAccount(
        wallet.getId(),
        "Account 10",
        passwordProvider,
    );

    assert.equal(wallet.getNextDerivationIndex(), 11);
    await assertStoredNextDerivationIndex(signerId, 11);

    await walletManager.removeAccount(wallet.getId(), accountId);
    walletManager.close(wallet.getId());

    const reopened: Wallet = await walletManager.open(signerId, passwordProvider);

    assert.equal(reopened.getNextDerivationIndex(), 11);
    assert.deepEqual(getAccountIndexes(reopened.getAccounts()), [9]);

    const { account } = await walletManager.deriveAccount(
        reopened.getId(),
        "Account 11",
        passwordProvider,
    );

    assert.equal(account.getIndex(), 11);
    assert.notEqual(account.getAddress(), highest.getAddress());
    await assertStoredNextDerivationIndex(signerId, 12);
});

test("opening a legacy HD wallet persists its normalized counter including hidden accounts", async () => {
    const walletManager = new WalletManager();
    const wallet: Wallet = await walletManager.createHD(
        { accountName: "Main account", index: 9 },
        hdSecretProvider,
    );
    const signerId: string = wallet.getSigner().getId();
    const { accountId } = await walletManager.deriveAccount(
        wallet.getId(),
        "Account 10",
        passwordProvider,
    );
    await walletManager.hideAccount(wallet.getId(), accountId);
    await StorageManager.updateSigner(signerId, {
        nextDerivationIndex: undefined,
    });
    walletManager.close(wallet.getId());

    const reopened: Wallet = await walletManager.open(signerId, passwordProvider);

    assert.equal(reopened.getNextDerivationIndex(), 11);
    await assertStoredNextDerivationIndex(signerId, 11);
    assert.deepEqual(getAccountIndexes(reopened.getHiddenAccounts()), [10]);
});

test("a rejected derivation counter write leaves accounts and index unchanged", async (t) => {
    const walletManager = new WalletManager();
    const wallet: Wallet = await walletManager.createHD(
        { accountName: "Main account" },
        hdSecretProvider,
    );
    const signerId: string = wallet.getSigner().getId();
    const writeError = new Error("Derivation counter write rejected");
    const saveAccount = t.mock.method(StorageManager, "saveAccount");
    t.mock.method(
        StorageManager,
        "updateSigner",
        async () => {
            throw writeError;
        },
        { times: 1 },
    );

    await assert.rejects(
        walletManager.deriveAccount(
            wallet.getId(),
            "Account 1",
            passwordProvider,
        ),
        (error) => error === writeError,
    );

    assert.equal(saveAccount.mock.callCount(), 0);
    assert.equal(wallet.getNextDerivationIndex(), 1);
    assert.deepEqual(getAccountIndexes(wallet.getAccounts()), [0]);
    await assertStoredNextDerivationIndex(signerId, 1);

    const { account } = await walletManager.deriveAccount(
        wallet.getId(),
        "Retried account",
        passwordProvider,
    );

    assert.equal(account.getIndex(), 1);
    await assertStoredNextDerivationIndex(signerId, 2);
});

test("a rejected account write preserves the reserved derivation index without publishing an account", async (t) => {
    const walletManager = new WalletManager();
    const wallet: Wallet = await walletManager.createHD(
        { accountName: "Main account" },
        hdSecretProvider,
    );
    const signerId: string = wallet.getSigner().getId();
    const writeError = new Error("Account storage write rejected");
    t.mock.method(
        StorageManager,
        "saveAccount",
        async () => {
            throw writeError;
        },
        { times: 1 },
    );

    await assert.rejects(
        walletManager.deriveAccount(
            wallet.getId(),
            "Account 1",
            passwordProvider,
        ),
        (error) => error === writeError,
    );

    assert.deepEqual(getAccountIndexes(wallet.getAccounts()), [0]);
    assert.equal(
        (await StorageManager.getAccountsBySignerId(signerId)).length,
        1,
    );
    assert.equal(wallet.getNextDerivationIndex(), 2);
    await assertStoredNextDerivationIndex(signerId, 2);

    walletManager.close(wallet.getId());
    const reopened: Wallet = await walletManager.open(signerId, passwordProvider);
    const { account } = await walletManager.deriveAccount(
        reopened.getId(),
        "Account 2",
        passwordProvider,
    );

    assert.equal(account.getIndex(), 2);
    assert.deepEqual(getAccountIndexes(reopened.getAccounts()), [0, 2]);
    await assertStoredNextDerivationIndex(signerId, 3);
});

test("HD derivation reads the latest stored counter across open wallet instances", async () => {
    const firstManager = new WalletManager();
    const secondManager = new WalletManager();
    const firstWallet: Wallet = await firstManager.createHD(
        { accountName: "Main account" },
        hdSecretProvider,
    );
    const signerId: string = firstWallet.getSigner().getId();
    const secondWallet: Wallet = await secondManager.open(
        signerId,
        passwordProvider,
    );

    const first = await firstManager.deriveAccount(
        firstWallet.getId(),
        "Account 1",
        passwordProvider,
    );
    const second = await secondManager.deriveAccount(
        secondWallet.getId(),
        "Account 2",
        passwordProvider,
    );

    assert.equal(first.account.getIndex(), 1);
    assert.equal(second.account.getIndex(), 2);

    await secondManager.removeAccount(secondWallet.getId(), second.accountId);
    const third = await firstManager.deriveAccount(
        firstWallet.getId(),
        "Account 3",
        passwordProvider,
    );

    assert.equal(third.account.getIndex(), 3);
    await assertStoredNextDerivationIndex(signerId, 4);
});

test("account removal checks the last visible account in storage", async () => {
    const firstManager = new WalletManager();
    const secondManager = new WalletManager();
    const firstWallet: Wallet = await firstManager.createHD(
        { accountName: "Main account" },
        hdSecretProvider,
    );
    const signerId: string = firstWallet.getSigner().getId();
    const rootAccountId: string = firstWallet.getAccounts()[0].getId();
    const { accountId } = await firstManager.deriveAccount(
        firstWallet.getId(),
        "Account 1",
        passwordProvider,
    );
    const secondWallet: Wallet = await secondManager.open(
        signerId,
        passwordProvider,
    );

    await firstManager.removeAccount(firstWallet.getId(), accountId);

    await assert.rejects(
        secondManager.removeAccount(secondWallet.getId(), rootAccountId),
        LastAccountRemovalError,
    );

    assert.equal((await StorageManager.getAccount(rootAccountId)).index, 0);
    assert.equal(secondWallet.getAccountsMap().has(rootAccountId), true);
});

test("in-flight HD persistence excludes concurrent account and wallet removal", async (t) => {
    const walletManager = new WalletManager();
    const wallet: Wallet = await walletManager.createHD(
        { accountName: "Main account" },
        hdSecretProvider,
    );
    const walletId: string = wallet.getId();
    const signerId: string = wallet.getSigner().getId();
    const rootAccountId: string = wallet.getAccounts()[0].getId();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const saveAccount = StorageManager.saveAccount;
    t.mock.method(
        StorageManager,
        "saveAccount",
        async (...args: Parameters<typeof saveAccount>) => {
            started.resolve();
            await release.promise;

            await saveAccount(...args);
        },
        { times: 1 },
    );

    const deriving = walletManager.deriveAccount(
        walletId,
        "Account 1",
        passwordProvider,
    );

    try {
        await Promise.race([
            started.promise,
            deriving.then(() =>
                assert.fail("Derivation completed before saving"),
            ),
        ]);

        await assert.rejects(
            () => walletManager.removeAccount(walletId, rootAccountId),
            WalletActionInProgressError,
        );
        await assert.rejects(
            () => walletManager.delete(walletId),
            WalletActionInProgressError,
        );
        await assert.rejects(
            () => walletManager.deletePersisted(wallet),
            WalletActionInProgressError,
        );

        assert.equal(walletManager.get(walletId), wallet);
        assert.deepEqual(getAccountIndexes(wallet.getAccounts()), [0]);
        await assertStoredNextDerivationIndex(signerId, 2);
    } finally {
        release.resolve();
        await deriving;
    }

    assert.deepEqual(getAccountIndexes(wallet.getAccounts()), [0, 1]);
    assert.equal(
        (await StorageManager.getAccountsBySignerId(signerId)).length,
        2,
    );
});

test("account removal persists the highest index before deletion and leaves memory intact on failure", async (t) => {
    const walletManager = new WalletManager();
    const wallet: Wallet = await walletManager.createHD(
        { accountName: "Main account" },
        hdSecretProvider,
    );
    const signerId: string = wallet.getSigner().getId();
    const { account, accountId } = await walletManager.deriveAccount(
        wallet.getId(),
        "Account 1",
        passwordProvider,
    );
    await StorageManager.updateSigner(signerId, { nextDerivationIndex: 1 });
    const writeError = new Error("Derivation counter write rejected");
    const deleteAccount = t.mock.method(StorageManager, "deleteAccount");
    t.mock.method(
        StorageManager,
        "updateSigner",
        async () => {
            throw writeError;
        },
        { times: 1 },
    );

    await assert.rejects(
        walletManager.removeAccount(wallet.getId(), accountId),
        (error) => error === writeError,
    );

    assert.equal(deleteAccount.mock.callCount(), 0);
    assert.equal(wallet.getAccount(accountId), account);
    assert.equal((await StorageManager.getAccount(accountId)).index, 1);

    deleteAccount.mock.restore();

    const deleteError = new Error("Account deletion rejected");
    t.mock.method(
        StorageManager,
        "deleteAccount",
        async () => {
            throw deleteError;
        },
        { times: 1 },
    );

    await assert.rejects(
        walletManager.removeAccount(wallet.getId(), accountId),
        (error) => error === deleteError,
    );

    assert.equal(wallet.getAccount(accountId), account);
    assert.equal((await StorageManager.getAccount(accountId)).index, 1);
    await assertStoredNextDerivationIndex(signerId, 2);

    await walletManager.removeAccount(wallet.getId(), accountId);

    assert.deepEqual(getAccountIndexes(wallet.getAccounts()), [0]);
    assert.equal(wallet.getNextDerivationIndex(), 2);
    await assertStoredNextDerivationIndex(signerId, 2);
});

test("should persist hidden HD accounts and expose them in wallet metadata", async () => {
    console.log("\n=== HIDDEN HD ACCOUNTS IN STORAGE ===");

    const walletManager = new WalletManager();

    const wallet = await walletManager.createHD(
        { accountName: "Main account" },
        hdSecretProvider,
    );

    const signerId = wallet.getSigner().getId();

    const { accountId: hiddenAccountId } = await walletManager.deriveAccount(
        wallet.getId(),
        "Account 1",
        passwordProvider,
    );

    await walletManager.deriveAccount(
        wallet.getId(),
        "Account 2",
        passwordProvider,
    );

    await walletManager.hideAccount(wallet.getId(), hiddenAccountId);

    assert.equal((await StorageManager.getAccount(hiddenAccountId)).hidden, true);

    const hiddenMetadata = await getWalletMetadata(walletManager, signerId);

    console.log("    Visible metadata:", hiddenMetadata?.accounts);
    console.log("    Hidden metadata:", hiddenMetadata?.hiddenAccounts);

    assert.deepEqual(getMetadataIndexes(hiddenMetadata?.accounts), [0, 2]);
    assert.deepEqual(getMetadataIndexes(hiddenMetadata?.hiddenAccounts), [1]);
    assert.equal(hiddenMetadata?.hiddenAccounts?.[0].id, hiddenAccountId);

    const reopenedManager = new WalletManager();

    const reopened = await reopenedManager.open(signerId, passwordProvider);

    assert.deepEqual(getAccountIndexes(reopened.getAccounts()), [0, 2]);
    assert.deepEqual(getAccountIndexes(reopened.getHiddenAccounts()), [1]);

    await reopenedManager.unhideAccount(reopened.getId(), hiddenAccountId);

    assert.equal(
        (await StorageManager.getAccount(hiddenAccountId)).hidden,
        false,
    );

    const restoredMetadata = await getWalletMetadata(reopenedManager, signerId);

    assert.deepEqual(getMetadataIndexes(restoredMetadata?.accounts), [0, 1, 2]);
    assert.deepEqual(restoredMetadata?.hiddenAccounts, []);
    assert.deepEqual(getAccountIndexes(reopened.getAccounts()), [0, 1, 2]);
});

test("should keep account visibility unchanged when storage rejects hide or unhide", async (t) => {
    const walletManager = new WalletManager();

    const wallet = await walletManager.createHD(
        { accountName: "Main account" },
        hdSecretProvider,
    );

    const walletId = wallet.getId();
    const { account, accountId } = await walletManager.deriveAccount(
        walletId,
        "Account 1",
        passwordProvider,
    );

    const writeError = new Error("Account storage write rejected");
    const rejectNextWrite = () =>
        t.mock.method(
            StorageManager,
            "updateAccount",
            async () => {
                throw writeError;
            },
            { times: 1 },
        );

    rejectNextWrite();
    await assert.rejects(
        walletManager.hideAccount(walletId, accountId),
        (error) => error === writeError,
    );

    assert.equal(wallet.getAccount(accountId), account);
    assert.deepEqual(wallet.getHiddenAccounts(), []);
    assert.notEqual(
        (await StorageManager.getAccount(accountId)).hidden,
        true,
    );

    await walletManager.hideAccount(walletId, accountId);

    rejectNextWrite();
    await assert.rejects(
        walletManager.unhideAccount(walletId, accountId),
        (error) => error === writeError,
    );

    assert.deepEqual(wallet.getHiddenAccounts(), [account]);
    assert.equal(wallet.getAccountsMap().has(accountId), false);
    assert.equal((await StorageManager.getAccount(accountId)).hidden, true);

    await walletManager.unhideAccount(walletId, accountId);

    assert.equal(wallet.getAccount(accountId), account);
});

test("should delete hidden HD account records together with the wallet", async () => {
    console.log("\n=== HIDDEN HD ACCOUNTS ON WALLET DELETE ===");

    const walletManager = new WalletManager();

    const wallet = await walletManager.createHD(
        { accountName: "Main account" },
        hdSecretProvider,
    );

    const { accountId } = await walletManager.deriveAccount(
        wallet.getId(),
        "Account 1",
        passwordProvider,
    );

    await walletManager.hideAccount(wallet.getId(), accountId);

    assert.equal(wallet.getAccountsMap().size, 1);
    assert.equal((await StorageManager.getAccounts()).length, 2);

    await walletManager.delete(wallet.getId());

    assert.deepEqual(await StorageManager.getAccounts(), []);
    assert.deepEqual(await StorageManager.getSigners(), []);
});

test.afterEach(async () => {
    console.log("\n[CLEANUP] Clearing storage...");
    await SignersStorageRepository.getInstance().clearAllData();
    await AccountsStorageRepository.getInstance().clearAllData();
    console.log("[CLEANUP] Storage cleared\n");
});
