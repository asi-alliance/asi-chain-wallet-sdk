import test from "node:test";
import assert from "node:assert/strict";
import { MAX_KEYFILE_ACCOUNT_NAME_LENGTH } from "@config/index";
import SecretsProvider, {
    IHDSecret,
    IPrivateKeyCredentials,
} from "@domains/SecretsProvider";
import KeysManager from "@services/KeysManager";
import Wallet from "@domains/Wallet";
import Bip44Path from "@domains/Bip44Path";
import { ISignerRecord, WalletTypes } from "@domains/Signer";
import Account, { IAccountRecord } from "@domains/Account";
import CryptoService from "@services/Crypto";
import {
    AccountHideRejectedError,
    AccountHideRejectionReason,
    CustomErrorCode,
    HiddenAccountUpdateError,
    HDWalletOnlyOperationError,
    LastAccountRemovalError,
    UnknownAccountError,
} from "@domains/CustomError";
import MnemonicService from "@services/Mnemonic";

const MNEMONIC = MnemonicService.generateMnemonic();

const PASSWORD = "12345678";

const passwordProvider = new SecretsProvider(() => ({
    password: PASSWORD,
}));

const hdSecretProvider = new SecretsProvider(() => ({
    password: PASSWORD,
    secret: { seed: MNEMONIC },
}));

const createPkProvider = (password: string) => {
    const privateKey = KeysManager.generateRandomKey();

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

const accountOptions = {
    name: "Main account",
};

const createSignerRecord = (wallet: Wallet): ISignerRecord => ({
    id: "signer-id",
    type: wallet.getType(),
    encryptedData: wallet.getSigner().getEncryptedSecret(),
    encryptedDataKey: wallet.getSigner().getEncryptedDataKey(),
    fingerprint: wallet.getSigner().getFingerprint(),
});

const createAccountRecords = (wallet: Wallet): IAccountRecord[] =>
    Array.from(wallet.getAccountsMap()).map(([id, account]) => ({
        id,
        signerId: "signer-id",
        name: account.getName(),
        index: account.getIndex(),
    }));

const getIndexes = (accounts: Account[]): (number | null)[] =>
    accounts.map((account: Account) => account.getIndex());

const createHDWallet = (index: number = 0): Promise<Wallet> =>
    Wallet.createHD(
        {
            accountOptions,
            pathOptions: {
                index,
            },
        },
        hdSecretProvider,
    );

const assertHideRejected = (
    wallet: Wallet,
    accountId: string,
    reason: AccountHideRejectionReason,
): void => {
    assert.throws(
        () => wallet.hideAccount(accountId),
        (error: unknown) => {
            assert.ok(error instanceof AccountHideRejectedError);
            assert.equal(error.code, CustomErrorCode.ACCOUNT_HIDE_REJECTED);
            assert.equal(error.reason, reason);
            assert.equal(error.walletId, wallet.getId());
            assert.equal(error.accountId, accountId);

            console.log("Account hide rejected:", error.message);

            return true;
        },
    );
};

const PAYLOAD =
    "0102030405060708091011121314151617181920212223242526272829303132";

const accountPayload = {
    name: "Main account",
};

test("account and wallet creation, derivation and rename enforce keyfile name bounds", async () => {
    const { provider } = createPkProvider(PASSWORD);
    const accountSecretProvider = new SecretsProvider(
        () => provider.getSecret().secret,
    );
    const maxName: string = "x".repeat(MAX_KEYFILE_ACCOUNT_NAME_LENGTH);
    const invalidNames: string[] = ["", "   ", `${maxName}x`];

    for (const name of invalidNames) {
        await assert.rejects(
            () => Account.create({ name }, accountSecretProvider),
            /Account name/,
        );
        await assert.rejects(
            () => Wallet.createPk({ name }, provider),
            /Account name/,
        );
        await assert.rejects(
            () =>
                Wallet.createHD(
                    { accountOptions: { name }, pathOptions: { index: 0 } },
                    hdSecretProvider,
                ),
            /Account name/,
        );
    }

    const pkWallet: Wallet = await Wallet.createPk({ name: maxName }, provider);
    assert.equal(pkWallet.getAccounts()[0].getName(), maxName);

    const wallet: Wallet = await Wallet.createHD(
        { accountOptions: { name: maxName }, pathOptions: { index: 0 } },
        hdSecretProvider,
    );
    const root: Account = wallet.getAccounts()[0];

    for (const name of invalidNames) {
        await assert.rejects(
            () => wallet.deriveAccount({ name }, passwordProvider),
            /Account name/,
        );
        assert.throws(
            () => wallet.updateAccount(root.getId(), { name }),
            /Account name/,
        );
    }

    assert.equal(root.getName(), maxName);
    assert.equal(wallet.getAccounts().length, 1);
    assert.equal(wallet.getNextDerivationIndex(), 1);

    const { account } = await wallet.deriveAccount(
        { name: maxName },
        passwordProvider,
    );
    assert.equal(account.getName(), maxName);
    wallet.updateAccount(account.getId(), { name: "Savings: account" });
    assert.equal(account.getName(), "Savings: account");
});

test("should create PK wallet", async () => {
    const { provider, privateKey } = createPkProvider(PASSWORD);

    const wallet = await Wallet.createPk(accountOptions, provider);

    const initialAccount = wallet.getAccounts()[0];

    const decrypted = (await CryptoService.decryptSignerData(
        wallet.getSigner().getEncryptedSecret(),
        passwordProvider,
    )) as IPrivateKeyCredentials;

    console.log("\n[PK Wallet Creation]");
    console.log("Wallet ID:", wallet.getId());
    console.log("Wallet Type:", wallet.getType());
    console.log("Accounts count:", wallet.getAccounts().length);
    console.log("Account name:", initialAccount.getName());
    console.log("Account index:", initialAccount.getIndex());
    console.log("Account address:", initialAccount.getAddress());
    console.log(
        "Private key restored:",
        Buffer.from(decrypted.privateKey).equals(Buffer.from(privateKey)),
    );

    assert.equal(wallet.getType(), WalletTypes.PRIVATE_KEY);
    assert.ok(wallet.getId());
    assert.ok(wallet.getSigner());
    assert.equal(wallet.getAccounts().length, 1);
    assert.ok(initialAccount);
    assert.equal(initialAccount.getName(), "Main account");
    assert.equal(initialAccount.getIndex(), null);
    assert.ok(initialAccount.getAddress());
    assert.deepEqual(decrypted.privateKey, privateKey);
});

test("PK wallet should reject account removal", async () => {
    const { provider } = createPkProvider(PASSWORD);

    const wallet = await Wallet.createPk(accountOptions, provider);

    const accountId = wallet.getAccounts()[0].getId();

    assert.throws(
        () => wallet.removeAccount(accountId),
        (error: unknown) => {
            assert.ok(error instanceof HDWalletOnlyOperationError);
            assert.equal(error.code, CustomErrorCode.HD_WALLET_ONLY_OPERATION);
            assert.equal(error.operation, "removeAccount");

            console.log("\n[PK Account Removal]");
            console.log("Rejected with:", error.name, error.message);

            return true;
        },
    );

    assert.equal(wallet.getAccounts().length, 1);
    assert.equal(wallet.getAccounts()[0].getId(), accountId);
});

test("PK wallet should reject hiding and unhiding accounts", async () => {
    const { provider } = createPkProvider(PASSWORD);

    const wallet = await Wallet.createPk(accountOptions, provider);

    const accountId = wallet.getAccounts()[0].getId();

    for (const operation of ["hideAccount", "unhideAccount"] as const) {
        assert.throws(
            () => wallet[operation](accountId),
            (error: unknown) => {
                assert.ok(error instanceof HDWalletOnlyOperationError);
                assert.equal(error.operation, operation);

                return true;
            },
        );
    }

    assert.equal(wallet.getAccounts().length, 1);
    assert.deepEqual(wallet.getHiddenAccounts(), []);
});

test("should sign payload with PK wallet signer", async () => {
    const { provider } = createPkProvider(PASSWORD);

    const wallet = await Wallet.createPk(accountOptions, provider);

    const result = await wallet.getSigner().sign(PAYLOAD, {
        passwordProvider,
    });

    console.log("\n[PK Signing]");
    console.log("Payload:", PAYLOAD);
    console.log("Signature length:", result.signature.length);
    console.log("Public key length:", result.publicKey.length);
    console.log("Signature:", Buffer.from(result.signature).toString("hex"));

    assert.ok(result.signature instanceof Uint8Array);
    assert.ok(result.publicKey instanceof Uint8Array);
});

test("should create HD wallet", async () => {
    const wallet = await Wallet.createHD(
        {
            accountOptions,
            pathOptions: {
                index: 0,
            },
        },
        hdSecretProvider,
    );

    const account = wallet.getAccounts()[0];

    const secret = (await CryptoService.decryptSignerData(
        wallet.getSigner().getEncryptedSecret(),
        passwordProvider,
    )) as IHDSecret;

    console.log("\n[HD Wallet Creation]");
    console.log("Wallet ID:", wallet.getId());
    console.log("Wallet Type:", wallet.getType());
    console.log("Account address:", account.getAddress());
    console.log("HD Path:", secret.rootHDPath.toString());
    console.log("Seed length:", secret.seed.length);

    assert.equal(wallet.getType(), WalletTypes.HD);
    assert.equal(wallet.getAccounts().length, 1);
    assert.ok(account);
    assert.ok(account.getAddress());
    assert.ok(typeof secret.seed === "string");
    assert.ok(secret.rootHDPath instanceof Bip44Path);
});

test("HD wallet should generate different addresses for different indexes", async () => {
    const wallet0 = await Wallet.createHD(
        {
            accountOptions,
            pathOptions: {
                index: 0,
            },
        },
        hdSecretProvider,
    );

    const wallet1 = await Wallet.createHD(
        {
            accountOptions,
            pathOptions: {
                index: 1,
            },
        },
        hdSecretProvider,
    );

    const address0 = wallet0.getAccounts()[0].getAddress();

    const address1 = wallet1.getAccounts()[0].getAddress();

    console.log("\n[HD Address Derivation]");
    console.log("Index 0 address:", address0);
    console.log("Index 1 address:", address1);
    console.log("Addresses different:", address0 !== address1);

    assert.notEqual(address0, address1);
});

test("should restore PK wallet", async () => {
    const { provider } = createPkProvider(PASSWORD);

    const original = await Wallet.createPk(accountOptions, provider);

    const restored = await Wallet.restore(
        {
            signerRecord: createSignerRecord(original),
            accountRecords: createAccountRecords(original),
        },
        passwordProvider,
    );

    const originalAddress = original.getAccounts()[0].getAddress();

    const restoredAddress = restored
        .getAccounts()
        .values()
        .next()
        .value?.getAddress();

    console.log("\n[PK Wallet Restore]");
    console.log("Original address:", originalAddress);
    console.log("Restored address:", restoredAddress);
    console.log(
        "Address restored correctly:",
        originalAddress === restoredAddress,
    );

    assert.equal(restored.getType(), WalletTypes.PRIVATE_KEY);
    assert.equal(restored.getAccounts().length, 1);
    assert.equal(restoredAddress, originalAddress);
});

test("should restore HD wallet", async () => {
    const original = await Wallet.createHD(
        {
            accountOptions,
            pathOptions: {
                index: 0,
            },
        },
        hdSecretProvider,
    );

    const restored = await Wallet.restore(
        {
            signerRecord: createSignerRecord(original),
            accountRecords: createAccountRecords(original),
        },
        passwordProvider,
    );

    const originalAddress = original.getAccounts()[0].getAddress();

    const restoredAddress = restored
        .getAccounts()
        .values()
        .next()
        .value?.getAddress();

    console.log("\n[HD Wallet Restore]");
    console.log("Original address:", originalAddress);
    console.log("Restored address:", restoredAddress);
    console.log("Restore successful:", originalAddress === restoredAddress);

    assert.equal(restoredAddress, originalAddress);
});

test("should fail decrypt with wrong password", async () => {
    const { provider } = createPkProvider(PASSWORD);

    const wallet = await Wallet.createPk(accountOptions, provider);

    const wrongPassword = new SecretsProvider(() => ({
        password: "wrong",
    }));

    let failed = false;

    try {
        await CryptoService.decryptSignerData(
            wallet.getSigner().getEncryptedSecret(),
            wrongPassword,
        );
    } catch (error) {
        failed = true;
    }

    console.log("\n[Wrong Password]");
    console.log("Decrypt failed correctly:", failed);

    assert.equal(failed, true);
});

test("PK and HD wallet should generate independent addresses", async () => {
    const pk = await Wallet.createPk(
        accountOptions,
        createPkProvider(PASSWORD).provider,
    );

    const hd = await Wallet.createHD(
        {
            accountOptions,
            pathOptions: {
                index: 0,
            },
        },
        hdSecretProvider,
    );

    const pkAddress = pk.getAccounts()[0].getAddress();

    const hdAddress = hd.getAccounts()[0].getAddress();

    console.log("\n[Wallet Type Independence]");
    console.log("PK address:", pkAddress);
    console.log("HD address:", hdAddress);
    console.log("Different:", pkAddress !== hdAddress);

    assert.notEqual(pkAddress, hdAddress);
});

test("HD wallet should update and remove accounts without reusing freed derivation indexes", async () => {
    const wallet = await Wallet.createHD(
        {
            accountOptions: accountPayload,
            pathOptions: {
                index: 0,
            },
        },
        hdSecretProvider,
    );

    console.log("\n=== INITIAL WALLET ===");

    console.log(
        wallet.getAccounts().map((account) => ({
            name: account.getName(),
            index: account.getIndex(),
            address: account.getAddress(),
        })),
    );

    //
    // LAST ACCOUNT CANNOT BE REMOVED
    //

    const initialAccountId = wallet.getAccounts()[0].getId();

    assert.throws(
        () => wallet.removeAccount(initialAccountId),
        (error: unknown) => {
            assert.ok(error instanceof LastAccountRemovalError);
            assert.equal(error.code, CustomErrorCode.LAST_ACCOUNT_REMOVAL);
            assert.equal(error.walletId, wallet.getId());
            assert.equal(error.accountId, initialAccountId);

            console.log("\nLast account removal rejected:", error.message);

            return true;
        },
    );

    assert.equal(wallet.getAccounts().length, 1);

    const account1 = await wallet.deriveAccount(
        {
            name: "Account 1",
        },
        passwordProvider,
    );

    const account2 = await wallet.deriveAccount(
        {
            name: "Account 2",
        },
        passwordProvider,
    );

    const account3 = await wallet.deriveAccount(
        {
            name: "Account 3",
        },
        passwordProvider,
    );

    console.log("\n=== AFTER DERIVATION ===");

    console.log(
        wallet.getAccounts().map((account) => ({
            name: account.getName(),
            index: account.getIndex(),
            address: account.getAddress(),
        })),
    );

    const accountsBeforeDelete = wallet
        .getAccounts()
        .map((account) => account.getIndex())
        .sort((a, b) => a! - b!);

    console.log("Indexes before delete:", accountsBeforeDelete);

    assert.deepEqual(accountsBeforeDelete, [0, 1, 2, 3]);

    //
    // UPDATE ACCOUNT 2
    //

    const account2Entry = wallet
        .getAccounts()
        .find((account) => account.getIndex() === 2);

    assert.ok(account2Entry);

    const account2Id = Array.from(wallet.getAccountsMap().entries()).find(
        ([, account]) => account === account2Entry,
    )?.[0];

    assert.ok(account2Id);

    wallet.updateAccount(account2Id, {
        name: "Updated Account 2",
    });

    console.log("\n=== AFTER UPDATE ACCOUNT 2 ===");

    console.log(
        wallet.getAccounts().map((account) => ({
            name: account.getName(),
            index: account.getIndex(),
        })),
    );

    assert.equal(
        wallet
            .getAccounts()
            .find((account) => account.getIndex() === 2)
            ?.getName(),
        "Updated Account 2",
    );

    //
    // DELETE ACCOUNT INDEX 2
    //

    const removed = wallet.removeAccount(account2Id);

    console.log("\nRemoved account:", removed);

    const indexesAfterDelete = wallet
        .getAccounts()
        .map((account) => account.getIndex())
        .sort((a, b) => a! - b!);

    console.log("Indexes after delete:", indexesAfterDelete);

    assert.deepEqual(indexesAfterDelete, [0, 1, 3]);

    const firstAccountAfterDelete = wallet.getAccounts()[0];

    console.log("First account after delete:", {
        name: firstAccountAfterDelete.getName(),
        index: firstAccountAfterDelete.getIndex(),
    });

    assert.equal(firstAccountAfterDelete.getId(), initialAccountId);
    assert.ok(wallet.getAccountsMap().has(initialAccountId));

    //
    // CREATE NEW ACCOUNT
    //

    const { account: newAccount } = await wallet.deriveAccount(
        {
            name: "New Account After Delete",
        },
        passwordProvider,
    );

    console.log("\nCreated account after delete:", {
        name: newAccount.getName(),
        index: newAccount.getIndex(),
        address: newAccount.getAddress(),
    });

    assert.equal(newAccount.getIndex(), 4);
    assert.notEqual(newAccount.getAddress(), removed.getAddress());
    assert.equal(wallet.getNextDerivationIndex(), 5);

    const finalIndexes = wallet
        .getAccounts()
        .map((account) => account.getIndex())
        .sort((a, b) => a! - b!);

    console.log("\nFinal indexes:", finalIndexes);

    assert.deepEqual(finalIndexes, [0, 1, 3, 4]);
});

test("HD wallet should hide and unhide accounts and keep the hidden index reserved", async () => {
    const wallet = await createHDWallet();

    await wallet.deriveAccount({ name: "Account 1" }, passwordProvider);

    const { account: hiddenAccount } = await wallet.deriveAccount(
        { name: "Account 2" },
        passwordProvider,
    );

    await wallet.deriveAccount({ name: "Account 3" }, passwordProvider);

    const hiddenAccountId = hiddenAccount.getId();

    assert.equal(wallet.hideAccount(hiddenAccountId), hiddenAccount);

    console.log("\n[HD Account Hide]");
    console.log("Visible indexes:", getIndexes(wallet.getAccounts()));
    console.log("Hidden indexes:", getIndexes(wallet.getHiddenAccounts()));

    assert.equal(hiddenAccount.isHidden(), true);
    assert.equal(wallet.getNextDerivationIndex(), 4);
    assert.deepEqual(getIndexes(wallet.getAccounts()), [0, 1, 3]);
    assert.deepEqual(getIndexes(wallet.getHiddenAccounts()), [2]);
    assert.equal(wallet.getAccountsMap().has(hiddenAccountId), false);

    const { account: derivedAfterHide } = await wallet.deriveAccount(
        { name: "Account 4" },
        passwordProvider,
    );

    console.log("Derived after hide:", derivedAfterHide.getIndex());

    assert.equal(derivedAfterHide.getIndex(), 4);
    assert.notEqual(derivedAfterHide.getAddress(), hiddenAccount.getAddress());

    assert.equal(wallet.unhideAccount(hiddenAccountId), hiddenAccount);

    assert.equal(hiddenAccount.isHidden(), false);
    assert.equal(wallet.getNextDerivationIndex(), 5);
    assert.deepEqual(getIndexes(wallet.getAccounts()), [0, 1, 2, 3, 4]);
    assert.deepEqual(wallet.getHiddenAccounts(), []);
    assert.equal(wallet.getAccount(hiddenAccountId), hiddenAccount);
});

test("HD wallet should treat a hidden account as removed for account operations", async () => {
    const wallet = await createHDWallet();

    await wallet.deriveAccount({ name: "Account 1" }, passwordProvider);

    const { account } = await wallet.deriveAccount(
        { name: "Account 2" },
        passwordProvider,
    );

    const accountId = account.getId();

    wallet.hideAccount(accountId);

    const assertUnknownAccount = (operation: () => unknown): void => {
        assert.throws(operation, (error: unknown) => {
            assert.ok(error instanceof UnknownAccountError);
            assert.equal(error.code, CustomErrorCode.UNKNOWN_ACCOUNT);
            assert.equal(error.walletId, wallet.getId());
            assert.equal(error.accountId, accountId);

            return true;
        });
    };

    assertUnknownAccount(() => wallet.getAccount(accountId));
    assertUnknownAccount(() => wallet.hideAccount(accountId));
    assertUnknownAccount(() => wallet.removeAccount(accountId));

    await assert.rejects(
        () => wallet.runAccountOperation(accountId, async () => undefined),
        UnknownAccountError,
    );

    const update = { name: "Renamed hidden account" };

    assert.throws(() => account.update(update), HiddenAccountUpdateError);
    assert.throws(
        () => wallet.updateAccount(accountId, update),
        HiddenAccountUpdateError,
    );

    assert.equal(account.getName(), "Account 2");
    assert.deepEqual(getIndexes(wallet.getHiddenAccounts()), [2]);

    wallet.unhideAccount(accountId);

    assertUnknownAccount(() => wallet.unhideAccount(accountId));

    assert.deepEqual(getIndexes(wallet.getAccounts()), [0, 1, 2]);

    wallet.removeAccount(accountId);

    assertUnknownAccount(() => wallet.updateAccount(accountId, update));
});

test("HD wallet should reject hiding the root account and the last visible account", async () => {
    const wallet = await createHDWallet(5);

    const [rootAccount] = wallet.getAccounts();

    console.log("\n[HD Account Hide Rejection]");

    assertHideRejected(
        wallet,
        rootAccount.getId(),
        AccountHideRejectionReason.ROOT_ACCOUNT,
    );

    const { account } = await wallet.deriveAccount(
        { name: "Account 6" },
        passwordProvider,
    );

    assertHideRejected(
        wallet,
        rootAccount.getId(),
        AccountHideRejectionReason.ROOT_ACCOUNT,
    );

    wallet.removeAccount(rootAccount.getId());

    assertHideRejected(
        wallet,
        account.getId(),
        AccountHideRejectionReason.LAST_VISIBLE_ACCOUNT,
    );

    assert.deepEqual(getIndexes(wallet.getAccounts()), [6]);
    assert.deepEqual(wallet.getHiddenAccounts(), []);
    assert.equal(wallet.getNextDerivationIndex(), 7);
});

test("restore rejects a hidden root at a nonzero HD index", async () => {
    const original = await createHDWallet(5);
    await original.deriveAccount({ name: "Visible" }, passwordProvider);
    const signerRecord = createSignerRecord(original);
    const accountRecords = original.getAccounts().map((account) => ({
        id: account.getId(),
        signerId: signerRecord.id,
        name: account.getName(),
        index: account.getIndex(),
        hidden: account.getIndex() === 5,
    }));

    await assert.rejects(
        Wallet.restore({ signerRecord, accountRecords }, passwordProvider),
        (error: unknown) =>
            error instanceof AccountHideRejectedError &&
            error.reason === AccountHideRejectionReason.ROOT_ACCOUNT,
    );
});

test("should restore hidden HD accounts and keep the root index", async () => {
    const original = await createHDWallet();

    await original.deriveAccount({ name: "Account 1" }, passwordProvider);
    await original.deriveAccount({ name: "Account 2" }, passwordProvider);

    const [rootAccount, hiddenAccount, lastAccount] = original.getAccounts();

    original.hideAccount(hiddenAccount.getId());

    const accountRecords: IAccountRecord[] = [
        rootAccount,
        hiddenAccount,
        lastAccount,
    ].map((account: Account) => ({
        id: account.getId(),
        signerId: "signer-id",
        name: account.getName(),
        index: account.getIndex(),
        hidden: account.isHidden(),
    }));

    const restored = await Wallet.restore(
        {
            signerRecord: createSignerRecord(original),
            accountRecords,
        },
        passwordProvider,
    );

    console.log("\n[HD Hidden Account Restore]");
    console.log("Visible indexes:", getIndexes(restored.getAccounts()));
    console.log("Hidden indexes:", getIndexes(restored.getHiddenAccounts()));

    assert.deepEqual(getIndexes(restored.getAccounts()), [0, 2]);
    assert.deepEqual(getIndexes(restored.getHiddenAccounts()), [1]);
    assert.equal(
        restored.getHiddenAccounts()[0].getAddress(),
        hiddenAccount.getAddress(),
    );

    assertHideRejected(
        restored,
        rootAccount.getId(),
        AccountHideRejectionReason.ROOT_ACCOUNT,
    );

    restored.hideAccount(lastAccount.getId());

    assert.deepEqual(getIndexes(restored.getAccounts()), [0]);
    assert.deepEqual(getIndexes(restored.getHiddenAccounts()), [1, 2]);
});

test("restore normalizes legacy and stored HD derivation indexes", async () => {
    const original: Wallet = await createHDWallet(9);
    const signerRecord: ISignerRecord = createSignerRecord(original);
    const [rootAccount] = createAccountRecords(original);
    const accountRecords: IAccountRecord[] = [
        rootAccount,
        {
            id: "hidden-account",
            signerId: signerRecord.id,
            name: "Hidden account",
            index: 15,
            hidden: true,
        },
    ];

    const cases = [
        { nextDerivationIndex: undefined, expected: 16 },
        { nextDerivationIndex: 10, expected: 16 },
        { nextDerivationIndex: 20, expected: 20 },
    ];

    for (const { nextDerivationIndex, expected } of cases) {
        const wallet: Wallet = await Wallet.restore(
            {
                signerRecord: { ...signerRecord, nextDerivationIndex },
                accountRecords,
            },
            passwordProvider,
        );

        assert.equal(wallet.getNextDerivationIndex(), expected);

        const { account } = await wallet.deriveAccount(
            { name: "Derived account" },
            passwordProvider,
        );

        assert.equal(account.getIndex(), expected);
        assert.equal(wallet.getNextDerivationIndex(), expected + 1);
    }

    const emptyWallet: Wallet = await Wallet.restore(
        { signerRecord, accountRecords: [] },
        passwordProvider,
    );

    assert.equal(emptyWallet.getNextDerivationIndex(), 9);

    const { account } = await emptyWallet.deriveAccount(
        { name: "Root account" },
        passwordProvider,
    );

    assert.equal(account.getIndex(), 9);
    assert.equal(emptyWallet.getNextDerivationIndex(), 10);
});

test("restore reserves the root index only when a legacy wallet has no counter", async () => {
    const original: Wallet = await Wallet.createHD(
        {
            pathOptions: { index: 9 },
            accountOptions: { name: "Earlier account", index: 3 },
        },
        hdSecretProvider,
    );
    const signerRecord: ISignerRecord = createSignerRecord(original);
    const accountRecords: IAccountRecord[] = createAccountRecords(original);

    assert.deepEqual(getIndexes(original.getAccounts()), [3]);
    assert.equal(original.getNextDerivationIndex(), 9);

    const cases = [
        { nextDerivationIndex: undefined, expected: 10 },
        { nextDerivationIndex: 9, expected: 9 },
    ];

    for (const { nextDerivationIndex, expected } of cases) {
        const wallet: Wallet = await Wallet.restore(
            {
                signerRecord: { ...signerRecord, nextDerivationIndex },
                accountRecords,
            },
            passwordProvider,
        );

        const { account } = await wallet.deriveAccount(
            { name: "After restore" },
            passwordProvider,
        );

        assert.equal(account.getIndex(), expected);
    }
});
