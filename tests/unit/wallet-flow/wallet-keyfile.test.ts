import test from "node:test";
import assert from "node:assert/strict";

import {
    ASI_WALLET_KEYFILE_VERSION,
    KeyfileTypes,
    MAX_KEYFILE_ACCOUNT_NAME_LENGTH,
    MAX_KEYFILE_ACCOUNTS,
} from "@config/index";
import Account from "@domains/Account";
import Bip44Path from "@domains/Bip44Path";
import Client, { IClientEventDispatcher } from "@domains/Client";
import SecretsProvider from "@domains/SecretsProvider";
import Wallet from "@domains/Wallet";
import { NodeApiProfile } from "@domains/NodeApiProfile";
import { NetworkName, TNetworksConfig } from "@domains/Network";
import { WalletTypes } from "@domains/Signer";
import {
    DuplicateAccountError,
    DuplicateWalletError,
    InvalidKeyfileError,
    InvalidKeyfilePasswordError,
    KeyfileWalletNotFoundError,
    WalletAction,
    WalletActionInProgressError,
} from "@domains/CustomError";
import { SignersStorageRepository } from "@domains/SignersStorageRepository";
import { AccountsStorageRepository } from "@domains/AccountsStorageRepository";
import CryptoService, { EncryptedData } from "@services/Crypto";
import ExportKeyfileService, {
    IWalletKeyfile,
} from "@services/ExportKeyfileService";
import ImportKeyfileService, {
    IImportWalletKeyfileOptions,
} from "@services/ImportKeyfileService";
import KeyfileSerializer, {
    IKeyfileWalletAccount,
} from "@services/KeyfileSerializer";
import KeyFingerprintService from "@services/KeyFingerprint";
import KeysManager from "@services/KeysManager";
import StorageManager from "@services/StorageManager";
import WalletImportService, {
    IKeyfileAccountsImportPlan,
    IKeyfileAccountsImportResult,
    IKeyfileImportPreview,
    KeyfileImportAccountStatus,
} from "@services/WalletImport";
import WalletManager from "@services/WalletManager";
import WalletOperationGuardService from "@services/WalletOperationGuard";
import WalletPersistenceService from "@services/WalletPersistence";
import { encodeBase16 } from "@utils/codec";
import { ASI_COIN_TYPE } from "@utils/constants";
import MnemonicService from "@services/Mnemonic";

const MNEMONIC = MnemonicService.generateMnemonic();

const PASSWORD = "12345678";

const WRONG_PASSWORD = "87654321";

const STORAGE_OPTIONS = { nodeStorageDir: ".tmp/wallet-keyfile" };

const NETWORK_NAME: NetworkName = "local";

const NETWORKS_CONFIG: TNetworksConfig = {
    [NETWORK_NAME]: {
        ValidatorURL: "http://localhost:40403",
        ReadOnlyURL: "http://localhost:40403",
        IndexerURL: "http://localhost:9090",
        nodeApiProfile: NodeApiProfile.RUST,
    },
};

let testClient: Client | undefined;

const createClient = async (
    eventDispatcher?: IClientEventDispatcher,
): Promise<Client> => {
    testClient = await Client.create({
        networksConfig: NETWORKS_CONFIG,
        defaultNetwork: NETWORK_NAME,
        storageOptions: STORAGE_OPTIONS,
        eventDispatcher,
    });
    return testClient;
};

const createUpgradeTrackingClient = async (): Promise<{
    client: Client;
    upgradedWalletIds: string[];
}> => {
    const upgradedWalletIds: string[] = [];

    const client: Client = await createClient({
        onWalletFingerprintUpgraded: (walletId: string) => {
            upgradedWalletIds.push(walletId);
        },
    });

    return { client, upgradedWalletIds };
};

const passwordProvider = new SecretsProvider(() => ({ password: PASSWORD }));

const hdSecretProvider = new SecretsProvider(() => ({
    password: PASSWORD,
    secret: { seed: MNEMONIC },
}));

const createPkProvider = (privateKey: Uint8Array): SecretsProvider =>
    new SecretsProvider(() => ({
        password: PASSWORD,
        secret: { privateKey },
    }));

interface IAccountSnapshot {
    name: string;
    index: number | null;
    address: string;
}

const snapshotAccounts = (wallet: Wallet): IAccountSnapshot[] =>
    wallet
        .getAccounts()
        .map((account: Account) => ({
            name: account.getName(),
            index: account.getIndex(),
            address: account.getAddress() as string,
        }))
        .sort((left, right) => (left.index ?? 0) - (right.index ?? 0));

const exportKeyfile = (wallet: Wallet): Promise<IWalletKeyfile> =>
    ExportKeyfileService.exportWalletKeyfile(wallet, passwordProvider);

const readKeyfileAccounts = (
    keyfile: IWalletKeyfile,
): Promise<IKeyfileWalletAccount[]> =>
    ImportKeyfileService.decryptKeyfileAccounts(keyfile, passwordProvider);

const encryptKeyfileAccounts = (accounts: unknown): Promise<EncryptedData> =>
    CryptoService.encryptWithPassword(JSON.stringify(accounts), PASSWORD);

const importKeyfile = async (
    walletManager: WalletManager,
    source: unknown,
    password: string = PASSWORD,
    options?: IImportWalletKeyfileOptions,
): Promise<Wallet> => {
    const provider = new SecretsProvider(() => ({ password }));

    return walletManager.importKeyfile(
        await ImportKeyfileService.toImportPayload(
            ImportKeyfileService.parseWalletKeyfile(source),
            provider,
            options,
        ),
        provider,
    );
};

const previewKeyfileImport = (
    source: unknown,
): Promise<Omit<IKeyfileImportPreview, "isExistingWalletOpen">> =>
    WalletImportService.previewKeyfileImport(source, passwordProvider);

const createKeyfileAccounts = async (
    source: unknown,
    options?: IImportWalletKeyfileOptions,
): Promise<Account[]> => {
    const { payload, secretProvider, signerId }: IKeyfileAccountsImportPlan =
        await WalletImportService.prepareKeyfileAccountsImport(
            source,
            passwordProvider,
            options,
        );

    return WalletPersistenceService.createAccounts(
        signerId,
        payload.accounts,
        secretProvider,
        undefined,
        payload.nextDerivationIndex,
    );
};

const accountIndexes = (accounts: Account[]): (number | null)[] =>
    accounts
        .map((account: Account) => account.getIndex())
        .sort((left, right) => (left ?? 0) - (right ?? 0));

const createHDWalletWithMissingAccount = async (
    walletManager: WalletManager,
): Promise<{ wallet: Wallet; keyfile: IWalletKeyfile }> => {
    const wallet: Wallet = await walletManager.createHD(
        { accountName: "Main" },
        hdSecretProvider,
    );

    const { accountId } = await walletManager.deriveAccount(
        wallet.getId(),
        "Second",
        passwordProvider,
    );

    await walletManager.deriveAccount(
        wallet.getId(),
        "Third",
        passwordProvider,
    );

    const keyfile: IWalletKeyfile = await exportKeyfile(wallet);

    await walletManager.removeAccount(wallet.getId(), accountId);

    return { wallet, keyfile };
};

const createHDWalletWithIndexGap = async (
    walletManager: WalletManager,
): Promise<Wallet> => {
    const wallet: Wallet = await walletManager.createHD(
        { accountName: "Main" },
        hdSecretProvider,
    );

    const { accountId } = await walletManager.deriveAccount(
        wallet.getId(),
        "Second",
        passwordProvider,
    );

    await walletManager.deriveAccount(
        wallet.getId(),
        "Third",
        passwordProvider,
    );
    await walletManager.removeAccount(wallet.getId(), accountId);

    return wallet;
};

const createCustomHDPath = (): Bip44Path =>
    new Bip44Path({
        coinType: ASI_COIN_TYPE,
        account: 1,
        change: 0,
        index: 0,
    });

const exportCustomPathKeyfile = async (): Promise<IWalletKeyfile> =>
    exportKeyfile(
        await Wallet.createHD(
            {
                pathOptions: { customHDPath: createCustomHDPath() },
                accountOptions: { name: "Custom path" },
            },
            hdSecretProvider,
        ),
    );

const storeLegacyFingerprint = async (wallet: Wallet): Promise<string> => {
    const legacyFingerprint: string =
        await KeyFingerprintService.fromMnemonic(MNEMONIC);

    await StorageManager.updateSigner(wallet.getSigner().getId(), {
        fingerprint: legacyFingerprint,
    });

    return legacyFingerprint;
};

const isSignedByShownKey = async (
    wallet: Wallet,
    account: Account,
): Promise<boolean> => {
    const { publicKey } = await wallet.getSigner().sign("00".repeat(32), {
        passwordProvider,
        index: account.getIndex() as number,
    });

    return encodeBase16(publicKey) === encodeBase16(account.getPublicKey());
};

test.before(async () => {
    await StorageManager.init(STORAGE_OPTIONS);
});

test("private key keyfile carries the encrypted secret and a single account", async () => {
    console.log("\n=== PRIVATE KEY KEYFILE EXPORT ===");

    const walletManager = new WalletManager();
    const privateKey: Uint8Array = KeysManager.generateRandomKey();

    const wallet: Wallet = await walletManager.createPrivateKey(
        "Main",
        createPkProvider(privateKey),
    );

    const keyfile: IWalletKeyfile = await exportKeyfile(wallet);

    const serialized: string = ExportKeyfileService.toJSON(keyfile);

    const accounts: IKeyfileWalletAccount[] =
        await readKeyfileAccounts(keyfile);

    console.log("    Wallet type:", keyfile.walletType);
    console.log("    Accounts:", accounts);

    assert.equal(keyfile.type, KeyfileTypes.WALLET);
    assert.equal(keyfile.version, ASI_WALLET_KEYFILE_VERSION);
    assert.equal(keyfile.walletType, WalletTypes.PRIVATE_KEY);
    assert.equal(accounts.length, 1);
    assert.deepEqual(accounts[0], { name: "Main", index: null });
    assert.deepEqual(
        keyfile.encryptedPrivateData,
        wallet.getSigner().getEncryptedSecret(),
    );
    assert.equal(serialized.includes(encodeBase16(privateKey)), false);
    assert.equal(serialized.includes("Main"), false);
    assert.equal(
        serialized.includes(wallet.getAccounts()[0].getAddress()),
        false,
    );
});

test("hd keyfile keeps every account with its derivation index", async () => {
    console.log("\n=== HD KEYFILE EXPORT ===");

    const walletManager = new WalletManager();

    const wallet: Wallet = await createHDWalletWithIndexGap(walletManager);

    const keyfile: IWalletKeyfile = await exportKeyfile(wallet);

    const accounts: IKeyfileWalletAccount[] =
        await readKeyfileAccounts(keyfile);

    const exportedIndexes: (number | null)[] = accounts
        .map((account: IKeyfileWalletAccount) => account.index)
        .sort((left, right) => (left ?? 0) - (right ?? 0));

    console.log("    Exported accounts:", accounts);

    assert.equal(keyfile.walletType, WalletTypes.HD);
    assert.equal(accounts.length, 2);
    assert.deepEqual(exportedIndexes, [0, 2]);
    assert.deepEqual(
        accounts.map((account: IKeyfileWalletAccount) => account.name).sort(),
        ["Main", "Third"],
    );
    assert.equal(
        ExportKeyfileService.toJSON(keyfile).includes(MNEMONIC),
        false,
    );
});

test("account keyfile exports metadata without any secret", async () => {
    console.log("\n=== ACCOUNT KEYFILE EXPORT ===");

    const walletManager = new WalletManager();

    const wallet: Wallet = await walletManager.createHD(
        { accountName: "Main" },
        hdSecretProvider,
    );

    const account: Account = wallet.getAccounts()[0];

    const serialized: string = ExportKeyfileService.toJSON(
        ExportKeyfileService.exportAccountKeyfile(account),
    );

    console.log("    Account keyfile:", serialized);

    const parsed = JSON.parse(serialized);

    assert.equal(parsed.type, KeyfileTypes.ACCOUNT);
    assert.deepEqual(parsed.account, {
        name: "Main",
        address: account.getAddress(),
        index: 0,
    });
    assert.equal("encryptedPrivateData" in parsed, false);
    assert.equal("walletType" in parsed, false);
    assert.equal(serialized.includes(MNEMONIC), false);
});

test("private key keyfile round trip restores the same address", async () => {
    console.log("\n=== PRIVATE KEY KEYFILE ROUND TRIP ===");

    const walletManager = new WalletManager();
    const privateKey: Uint8Array = KeysManager.generateRandomKey();

    const wallet: Wallet = await walletManager.createPrivateKey(
        "Main",
        createPkProvider(privateKey),
    );

    const keyfile: IWalletKeyfile = await exportKeyfile(wallet);

    const originalAccounts: IAccountSnapshot[] = snapshotAccounts(wallet);
    const originalFingerprint: string = wallet.getSigner().getFingerprint();
    const originalSignerId: string = wallet.getSigner().getId();

    await walletManager.delete(wallet.getId());

    const imported: Wallet = await importKeyfile(walletManager, keyfile);

    console.log("    Original accounts:", originalAccounts);
    console.log("    Imported accounts:", snapshotAccounts(imported));

    assert.equal(imported.getType(), WalletTypes.PRIVATE_KEY);
    assert.deepEqual(snapshotAccounts(imported), originalAccounts);
    assert.equal(imported.getSigner().getFingerprint(), originalFingerprint);
    assert.notEqual(imported.getSigner().getId(), originalSignerId);
    assert.equal(
        imported.getAccounts()[0].getAddress(),
        originalAccounts[0].address,
    );
    assert.equal((await StorageManager.getSigners()).length, 1);
    assert.equal((await StorageManager.getAccounts()).length, 1);
});

test("legacy hd keyfile restores every account and derives above the highest index", async () => {
    console.log("\n=== HD KEYFILE ROUND TRIP ===");

    const walletManager = new WalletManager();

    const wallet: Wallet = await createHDWalletWithIndexGap(walletManager);

    const keyfile: IWalletKeyfile = await exportKeyfile(wallet);

    const originalAccounts: IAccountSnapshot[] = snapshotAccounts(wallet);

    await walletManager.delete(wallet.getId());

    const legacyKeyfile: IWalletKeyfile = {
        ...keyfile,
        encryptedAccounts: await encryptKeyfileAccounts(
            await readKeyfileAccounts(keyfile),
        ),
    };

    const imported: Wallet = await importKeyfile(walletManager, legacyKeyfile);

    console.log("    Original accounts:", originalAccounts);
    console.log("    Imported accounts:", snapshotAccounts(imported));

    assert.equal(imported.getType(), WalletTypes.HD);
    assert.deepEqual(snapshotAccounts(imported), originalAccounts);
    assert.equal((await StorageManager.getAccounts()).length, 2);

    const { account } = await walletManager.deriveAccount(
        imported.getId(),
        "Next account",
        passwordProvider,
    );

    console.log("    Derived after import:", {
        index: account.getIndex(),
        address: account.getAddress(),
    });

    assert.equal(account.getIndex(), 3);
});

test("legacy hd keyfile import skips the missing root index", async () => {
    const client: Client = await createClient();
    const wallet: Wallet = await Wallet.createHD(
        {
            pathOptions: { index: 9 },
            accountOptions: { name: "Earlier account", index: 3 },
        },
        hdSecretProvider,
    );
    const keyfile: IWalletKeyfile = await exportKeyfile(wallet);
    const legacyKeyfile: IWalletKeyfile = {
        ...keyfile,
        encryptedAccounts: await encryptKeyfileAccounts(
            await readKeyfileAccounts(keyfile),
        ),
    };

    const cases = [
        { source: legacyKeyfile, expectedIndex: 10 },
        { source: keyfile, expectedIndex: 9 },
    ];

    for (const { source, expectedIndex } of cases) {
        const imported: Wallet = await client.importWalletKeyfile(
            source,
            PASSWORD,
        );

        assert.deepEqual(accountIndexes(imported.getAccounts()), [3]);
        assert.equal(imported.getNextDerivationIndex(), expectedIndex);

        const { account } = await client.deriveAccount(
            imported.getId(),
            "After import",
            PASSWORD,
        );

        assert.equal(account.getIndex(), expectedIndex);

        await client.removeWallet(imported.getId());
    }
});

test("hd keyfile restores hidden addresses and resumes derivation after reopening", async () => {
    const walletManager = new WalletManager();

    const wallet: Wallet = await walletManager.createHD(
        { accountName: "Main" },
        hdSecretProvider,
    );

    const { account: hiddenAccount, accountId } =
        await walletManager.deriveAccount(
            wallet.getId(),
            "Hidden",
            passwordProvider,
        );

    await walletManager.hideAccount(wallet.getId(), accountId);

    const keyfile: IWalletKeyfile = await exportKeyfile(wallet);

    await walletManager.delete(wallet.getId());

    const imported: Wallet = await importKeyfile(walletManager, keyfile);
    const signerId: string = imported.getSigner().getId();

    assert.deepEqual(accountIndexes(imported.getAccounts()), [0]);
    assert.deepEqual(accountIndexes(imported.getHiddenAccounts()), [1]);
    assert.equal(
        imported.getHiddenAccounts()[0].getAddress(),
        hiddenAccount.getAddress(),
    );
    assert.equal(
        (await StorageManager.getSigner(signerId)).nextDerivationIndex,
        2,
    );

    const reopenedManager = new WalletManager();

    const reopened: Wallet = await reopenedManager.open(
        signerId,
        passwordProvider,
    );

    const { account: newAccount } = await reopenedManager.deriveAccount(
        reopened.getId(),
        "New account",
        passwordProvider,
    );

    assert.equal(newAccount.getIndex(), 2);
    assert.notEqual(newAccount.getAddress(), hiddenAccount.getAddress());

    const [reopenedHiddenAccount] = reopened.getHiddenAccounts();

    assert.equal(reopenedHiddenAccount.getAddress(), hiddenAccount.getAddress());
});

test("managed export uses the counter saved by another open wallet", async () => {
    const firstManager = new WalletManager();
    const secondManager = new WalletManager();
    const firstWallet: Wallet = await firstManager.createHD(
        { accountName: "Root" },
        hdSecretProvider,
    );
    const signerId: string = firstWallet.getSigner().getId();
    const secondWallet: Wallet = await secondManager.open(
        signerId,
        passwordProvider,
    );

    const { account: removed, accountId } = await firstManager.deriveAccount(
        firstWallet.getId(),
        "Removed account",
        passwordProvider,
    );
    await firstManager.removeAccount(firstWallet.getId(), accountId);

    assert.equal(secondWallet.getNextDerivationIndex(), 1);
    assert.equal(
        (await StorageManager.getSigner(signerId)).nextDerivationIndex,
        2,
    );

    const keyfile: IWalletKeyfile = await secondManager.exportWalletKeyfile(
        secondWallet.getId(),
        passwordProvider,
    );
    const payload = await ImportKeyfileService.toImportPayload(
        keyfile,
        passwordProvider,
    );

    assert.equal(payload.nextDerivationIndex, 2);
    assert.deepEqual(payload.accounts, [{ name: "Root", index: 0 }]);
    assert.equal(secondWallet.getNextDerivationIndex(), 1);

    const restored: Wallet = await Wallet.importKeyfile(
        payload,
        passwordProvider,
    );
    const { account } = await restored.deriveAccount(
        { name: "After restore" },
        passwordProvider,
    );

    assert.equal(account.getIndex(), 2);
    assert.notEqual(account.getAddress(), removed.getAddress());
});

test("managed export checks the password and stored counter before serialization", async (t) => {
    const walletManager = new WalletManager();
    const wallet: Wallet = await walletManager.createHD(
        { accountName: "Root" },
        hdSecretProvider,
    );
    const signerId: string = wallet.getSigner().getId();
    const wrongPasswordProvider = new SecretsProvider(() => ({
        password: WRONG_PASSWORD,
    }));

    await StorageManager.updateSigner(signerId, { nextDerivationIndex: -1 });

    const serializeWallet = t.mock.method(
        KeyfileSerializer,
        "serializeWallet",
    );

    await assert.rejects(
        () =>
            walletManager.exportWalletKeyfile(
                wallet.getId(),
                wrongPasswordProvider,
            ),
        InvalidKeyfilePasswordError,
    );

    await assert.rejects(
        () =>
            walletManager.exportWalletKeyfile(
                wallet.getId(),
                passwordProvider,
            ),
        (error: unknown) =>
            error instanceof InvalidKeyfileError &&
            error.message.includes("Invalid next derivation index"),
    );

    assert.equal(serializeWallet.mock.callCount(), 0);
});

test("keyfile exported as JSON can be imported back", async () => {
    console.log("\n=== JSON KEYFILE IMPORT ===");

    const walletManager = new WalletManager();

    const wallet: Wallet = await walletManager.createPrivateKey(
        "Main",
        createPkProvider(KeysManager.generateRandomKey()),
    );

    const serialized: string = ExportKeyfileService.toJSON(
        await exportKeyfile(wallet),
    );

    const originalAccounts: IAccountSnapshot[] = snapshotAccounts(wallet);

    await walletManager.delete(wallet.getId());

    const imported: Wallet = await importKeyfile(walletManager, serialized);

    assert.deepEqual(snapshotAccounts(imported), originalAccounts);
});

test("import fails with a wrong password", async () => {
    console.log("\n=== WRONG KEYFILE PASSWORD ===");

    const walletManager = new WalletManager();

    const wallet: Wallet = await walletManager.createPrivateKey(
        "Main",
        createPkProvider(KeysManager.generateRandomKey()),
    );

    const keyfile: IWalletKeyfile = await exportKeyfile(wallet);

    await walletManager.delete(wallet.getId());

    await assert.rejects(
        () => importKeyfile(walletManager, keyfile, WRONG_PASSWORD),
        InvalidKeyfilePasswordError,
    );

    assert.equal((await StorageManager.getSigners()).length, 0);
    assert.equal(walletManager.getAll().length, 0);
});

test("import rejects a keyfile whose secret does not match its wallet type", async () => {
    console.log("\n=== KEYFILE WALLET TYPE MISMATCH ===");

    const walletManager = new WalletManager();

    const wallet: Wallet = await walletManager.createHD(
        { accountName: "Main" },
        hdSecretProvider,
    );

    const keyfile: IWalletKeyfile = await exportKeyfile(wallet);

    await walletManager.delete(wallet.getId());

    await assert.rejects(
        async () =>
            importKeyfile(walletManager, {
                ...keyfile,
                walletType: WalletTypes.PRIVATE_KEY,
                encryptedAccounts: await encryptKeyfileAccounts([
                    { name: "Main", index: null },
                ]),
            }),
        (error: Error) =>
            error instanceof InvalidKeyfileError &&
            /does not match its wallet type/.test(error.message),
    );
});

test("import rejects malformed keyfiles", async () => {
    console.log("\n=== MALFORMED KEYFILES ===");

    const walletManager = new WalletManager();

    const wallet: Wallet = await walletManager.createHD(
        { accountName: "Main" },
        hdSecretProvider,
    );

    const keyfile: IWalletKeyfile = await exportKeyfile(wallet);

    const malformedKeyfiles: [string, unknown][] = [
        ["null source", null],
        ["broken json", "{ not a json"],
        ["foreign type", { ...keyfile, type: "other-wallet-keyfile" }],
        ["unsupported version", { ...keyfile, version: 999 }],
        ["unknown wallet type", { ...keyfile, walletType: "ledger" }],
        ["missing secret", { ...keyfile, encryptedPrivateData: undefined }],
        [
            "damaged secret",
            {
                ...keyfile,
                encryptedPrivateData: {
                    ...keyfile.encryptedPrivateData,
                    iv: 42,
                },
            },
        ],
        ["missing accounts", { ...keyfile, encryptedAccounts: undefined }],
        [
            "damaged accounts",
            {
                ...keyfile,
                encryptedAccounts: {
                    ...keyfile.encryptedAccounts,
                    iv: 42,
                },
            },
        ],
    ];

    for (const [reason, source] of malformedKeyfiles) {
        console.log("    Rejecting:", reason);

        assert.throws(
            () => ImportKeyfileService.parseWalletKeyfile(source),
            InvalidKeyfileError,
            reason,
        );
    }

    assert.doesNotThrow(() => ImportKeyfileService.parseWalletKeyfile(keyfile));
});

test("import rejects malformed keyfile accounts", async () => {
    console.log("\n=== MALFORMED KEYFILE ACCOUNTS ===");

    const walletManager = new WalletManager();

    const wallet: Wallet = await walletManager.createHD(
        { accountName: "Main" },
        hdSecretProvider,
    );

    const keyfile: IWalletKeyfile = await exportKeyfile(wallet);

    const malformedAccounts: [string, WalletTypes, unknown][] = [
        ["empty accounts", WalletTypes.HD, []],
        ["damaged account", WalletTypes.HD, [{ name: 1, index: 0 }]],
        [
            "duplicate account indexes",
            WalletTypes.HD,
            [
                { name: "First", index: 0 },
                { name: "Second", index: 0 },
            ],
        ],
        [
            "private key keyfile with several accounts",
            WalletTypes.PRIVATE_KEY,
            [
                { name: "First", index: null },
                { name: "Second", index: null },
            ],
        ],
        ["empty account name", WalletTypes.HD, [{ name: "", index: 0 }]],
        ["blank account name", WalletTypes.HD, [{ name: "   ", index: 0 }]],
        [
            "account name over the length limit",
            WalletTypes.HD,
            [
                {
                    name: "x".repeat(MAX_KEYFILE_ACCOUNT_NAME_LENGTH + 1),
                    index: 0,
                },
            ],
        ],
        ["negative hd index", WalletTypes.HD, [{ name: "Main", index: -1 }]],
        ["fractional hd index", WalletTypes.HD, [{ name: "Main", index: 1.5 }]],
        [
            "hd index outside the bip-32 range",
            WalletTypes.HD,
            [{ name: "Main", index: Bip44Path.MAX_COMPONENT_VALUE + 1 }],
        ],
        ["null hd index", WalletTypes.HD, [{ name: "Main", index: null }]],
        [
            "null hd index next to an explicit one",
            WalletTypes.HD,
            [
                { name: "First", index: 5 },
                { name: "Second", index: null },
            ],
        ],
        [
            "private key account with an index",
            WalletTypes.PRIVATE_KEY,
            [{ name: "Main", index: 0 }],
        ],
        [
            "accounts over the count limit",
            WalletTypes.HD,
            Array.from({ length: MAX_KEYFILE_ACCOUNTS + 1 }, (_, index) => ({
                name: `Account ${index}`,
                index,
            })),
        ],
    ];

    for (const [reason, walletType, accounts] of malformedAccounts) {
        const encryptedAccounts: EncryptedData =
            await encryptKeyfileAccounts(accounts);

        console.log("    Rejecting:", reason);

        await assert.rejects(
            () =>
                ImportKeyfileService.decryptKeyfileAccounts(
                    { ...keyfile, walletType, encryptedAccounts },
                    passwordProvider,
                ),
            InvalidKeyfileError,
            reason,
        );
    }
});

test("import accepts keyfile accounts at the validation limits", async () => {
    console.log("\n=== KEYFILE ACCOUNTS AT THE LIMITS ===");

    const walletManager = new WalletManager();

    const wallet: Wallet = await walletManager.createHD(
        { accountName: "Main" },
        hdSecretProvider,
    );

    const keyfile: IWalletKeyfile = await exportKeyfile(wallet);

    const accounts: IKeyfileWalletAccount[] = Array.from(
        { length: MAX_KEYFILE_ACCOUNTS },
        (_, index) => ({ name: `Account ${index}`, index }),
    );

    accounts[0] = {
        name: "x".repeat(MAX_KEYFILE_ACCOUNT_NAME_LENGTH),
        index: Bip44Path.MAX_COMPONENT_VALUE,
    };

    const decrypted: IKeyfileWalletAccount[] =
        await ImportKeyfileService.decryptKeyfileAccounts(
            {
                ...keyfile,
                encryptedAccounts: await encryptKeyfileAccounts(accounts),
            },
            passwordProvider,
        );

    console.log("    Accepted accounts:", decrypted.length);

    assert.equal(decrypted.length, MAX_KEYFILE_ACCOUNTS);
});

test("import preview lists every account of a wallet that is not stored yet", async () => {
    console.log("\n=== KEYFILE IMPORT PREVIEW ===");

    const walletManager = new WalletManager();

    const wallet: Wallet = await createHDWalletWithIndexGap(walletManager);

    const keyfile: IWalletKeyfile = await exportKeyfile(wallet);

    const originalAccounts: IAccountSnapshot[] = snapshotAccounts(wallet);

    await walletManager.delete(wallet.getId());

    const preview = await previewKeyfileImport(keyfile);

    console.log("    Preview accounts:", preview.accounts);

    assert.equal(preview.walletType, WalletTypes.HD);
    assert.equal(preview.existingSignerId, null);
    assert.deepEqual(
        preview.accounts.map(({ index }) => index),
        originalAccounts.map(({ index }) => index),
    );
    assert.deepEqual(
        preview.accounts.map(({ address }) => address),
        originalAccounts.map(({ address }) => address),
    );
    assert.deepEqual(
        preview.accounts.map(({ status }) => status),
        originalAccounts.map(() => KeyfileImportAccountStatus.NEW),
    );
    assert.deepEqual(
        preview.accounts.map(({ existingAccountId }) => existingAccountId),
        originalAccounts.map(() => null),
    );
});

test("import preview points to the stored wallet and marks imported accounts", async () => {
    console.log("\n=== KEYFILE IMPORT PREVIEW FOR A STORED WALLET ===");

    const walletManager = new WalletManager();

    const { wallet, keyfile } =
        await createHDWalletWithMissingAccount(walletManager);

    const preview = await previewKeyfileImport(keyfile);

    console.log("    Preview accounts:", preview.accounts);

    const statusByIndex = new Map(
        preview.accounts.map(({ index, status }) => [index, status]),
    );

    assert.equal(preview.existingSignerId, wallet.getSigner().getId());
    assert.equal(preview.accounts.length, 3);
    assert.equal(
        statusByIndex.get(0),
        KeyfileImportAccountStatus.ALREADY_IMPORTED,
    );
    assert.equal(statusByIndex.get(1), KeyfileImportAccountStatus.NEW);
    assert.equal(
        statusByIndex.get(2),
        KeyfileImportAccountStatus.ALREADY_IMPORTED,
    );
});

test("import preview rejects a private key keyfile that is already stored", async () => {
    console.log("\n=== KEYFILE IMPORT PREVIEW FOR A STORED PK WALLET ===");

    const walletManager = new WalletManager();

    const wallet: Wallet = await walletManager.createPrivateKey(
        "Main",
        createPkProvider(KeysManager.generateRandomKey()),
    );

    const keyfile: IWalletKeyfile = await exportKeyfile(wallet);

    await assert.rejects(
        () => previewKeyfileImport(keyfile),
        DuplicateWalletError,
    );
});

test("selected keyfile accounts are saved for the stored wallet", async () => {
    console.log("\n=== KEYFILE ACCOUNTS IMPORT ===");

    const walletManager = new WalletManager();

    const { keyfile } = await createHDWalletWithMissingAccount(walletManager);

    const importedAccounts: Account[] = await createKeyfileAccounts(keyfile, {
        accountIndexes: [1],
    });

    console.log(
        "    Imported account indexes:",
        accountIndexes(importedAccounts),
    );

    assert.equal(importedAccounts.length, 1);
    assert.equal(importedAccounts[0].getIndex(), 1);
    assert.equal(importedAccounts[0].getName(), "Second");
    assert.equal((await StorageManager.getSigners()).length, 1);
    assert.equal((await StorageManager.getAccounts()).length, 3);
});

test("importing an already imported account is rejected as a duplicate", async () => {
    console.log("\n=== DUPLICATE KEYFILE ACCOUNT IMPORT ===");

    const walletManager = new WalletManager();

    const { wallet, keyfile } =
        await createHDWalletWithMissingAccount(walletManager);

    await assert.rejects(
        () => createKeyfileAccounts(keyfile, { accountIndexes: [0] }),
        DuplicateAccountError,
    );

    assert.deepEqual(accountIndexes(wallet.getAccounts()), [0, 2]);
    assert.equal((await StorageManager.getAccounts()).length, 2);
});

test("accounts import is rejected when the keyfile has no stored wallet", async () => {
    console.log("\n=== KEYFILE ACCOUNTS IMPORT WITHOUT A STORED WALLET ===");

    const walletManager = new WalletManager();

    const wallet: Wallet = await createHDWalletWithIndexGap(walletManager);

    const keyfile: IWalletKeyfile = await exportKeyfile(wallet);

    await walletManager.delete(wallet.getId());

    await assert.rejects(
        () => createKeyfileAccounts(keyfile, { accountIndexes: [2] }),
        KeyfileWalletNotFoundError,
    );

    assert.equal((await StorageManager.getAccounts()).length, 0);
});

test("import rejects account indexes that are missing in the keyfile", async () => {
    console.log("\n=== UNKNOWN KEYFILE ACCOUNT INDEXES ===");

    const walletManager = new WalletManager();

    const { keyfile } = await createHDWalletWithMissingAccount(walletManager);

    await assert.rejects(
        () => createKeyfileAccounts(keyfile, { accountIndexes: [7] }),
        (error: Error) =>
            error instanceof InvalidKeyfileError &&
            /indexes 7/.test(error.message),
    );

    await assert.rejects(
        () => createKeyfileAccounts(keyfile, { accountIndexes: [] }),
        InvalidKeyfileError,
    );
});

test("keyfile accounts are imported into an open and into a closed wallet", async () => {
    console.log("\n=== KEYFILE ACCOUNTS IMPORT THROUGH THE CLIENT ===");

    const client: Client = await createClient();

    const exportedWallet: Wallet = await client.createHDWallet(
        { mnemonic: MNEMONIC, accountName: "Main" },
        PASSWORD,
    );

    await client.deriveAccount(exportedWallet.getId(), "Second", PASSWORD);
    await client.deriveAccount(exportedWallet.getId(), "Third", PASSWORD);
    const { accountId: removedAccountId } = await client.deriveAccount(
        exportedWallet.getId(),
        "Removed",
        PASSWORD,
    );
    await client.removeAccount(exportedWallet.getId(), removedAccountId);

    const exported: IWalletKeyfile = await client.exportWalletKeyfile(
        exportedWallet.getId(),
        PASSWORD,
    );
    const keyfile: string = ExportKeyfileService.toJSON(exported);
    const legacyKeyfile: IWalletKeyfile = {
        ...exported,
        encryptedAccounts: await encryptKeyfileAccounts([
            { name: "Second", index: 1 },
            { name: "Hidden", index: 9, hidden: true },
        ]),
    };

    await client.clearPersistence();

    await assert.rejects(
        () => client.importKeyfileAccounts(keyfile, PASSWORD),
        KeyfileWalletNotFoundError,
    );

    const storedWallet: Wallet = await client.createHDWallet(
        { mnemonic: MNEMONIC, accountName: "Main" },
        WRONG_PASSWORD,
    );

    const storedSignerId: string = storedWallet.getSigner().getId();

    await assert.rejects(
        () => client.importWalletKeyfile(keyfile, PASSWORD),
        DuplicateWalletError,
    );

    const openWalletPreview: IKeyfileImportPreview =
        await client.previewWalletKeyfileImport(keyfile, PASSWORD);

    assert.equal(openWalletPreview.existingSignerId, storedSignerId);
    assert.equal(openWalletPreview.isExistingWalletOpen, true);

    const openWalletImport: IKeyfileAccountsImportResult =
        await client.importKeyfileAccounts(keyfile, PASSWORD, {
            accountIndexes: [2],
        });

    console.log("    Open wallet accounts:", snapshotAccounts(storedWallet));

    assert.equal(openWalletImport.signerId, storedSignerId);
    assert.equal(openWalletImport.importedAccountIds.length, 1);
    assert.deepEqual(accountIndexes(storedWallet.getAccounts()), [0, 2]);
    assert.equal(storedWallet.getNextDerivationIndex(), 4);
    assert.equal(
        (await StorageManager.getSigner(storedSignerId)).nextDerivationIndex,
        4,
    );

    client.closeWallet(storedWallet.getId());

    const closedWalletPreview: IKeyfileImportPreview =
        await client.previewWalletKeyfileImport(keyfile, PASSWORD);

    assert.equal(closedWalletPreview.existingSignerId, storedSignerId);
    assert.equal(closedWalletPreview.isExistingWalletOpen, false);

    const closedWalletImport: IKeyfileAccountsImportResult =
        await client.importKeyfileAccounts(legacyKeyfile, PASSWORD, {
            accountIndexes: [1],
        });

    console.log(
        "    Imported account ids:",
        closedWalletImport.importedAccountIds,
    );

    assert.equal(closedWalletImport.signerId, storedSignerId);
    assert.equal(closedWalletImport.importedAccountIds.length, 1);
    assert.equal(client.getWalletManager().getBySignerId(storedSignerId), null);
    assert.equal((await StorageManager.getSigners()).length, 1);
    assert.equal((await StorageManager.getAccounts()).length, 3);
    assert.equal(
        (await StorageManager.getSigner(storedSignerId)).nextDerivationIndex,
        10,
    );

    const reopenedWallet: Wallet = await client.openWallet(
        storedSignerId,
        WRONG_PASSWORD,
    );

    console.log("    Reopened accounts:", snapshotAccounts(reopenedWallet));

    assert.deepEqual(accountIndexes(reopenedWallet.getAccounts()), [0, 1, 2]);
    assert.equal(reopenedWallet.getNextDerivationIndex(), 10);

    const olderKeyfile: IWalletKeyfile = {
        ...exported,
        encryptedAccounts: await encryptKeyfileAccounts({
            accounts: [{ name: "Historical account", index: 5 }],
            nextDerivationIndex: 6,
        }),
    };

    await client.importKeyfileAccounts(olderKeyfile, PASSWORD);

    assert.deepEqual(
        accountIndexes(reopenedWallet.getAccounts()),
        [0, 1, 2, 5],
    );
    assert.equal(reopenedWallet.getNextDerivationIndex(), 10);
    assert.equal(
        (await StorageManager.getSigner(storedSignerId)).nextDerivationIndex,
        10,
    );

    const { account: derived } = await client.deriveAccount(
        reopenedWallet.getId(),
        "Next account",
        WRONG_PASSWORD,
    );

    assert.equal(derived.getIndex(), 10);

    client.lockWallet(reopenedWallet.getId());
});

test("failed keyfile imports preserve counter reservations and leave accounts unpublished", async (t) => {
    const client: Client = await createClient();
    const wallet: Wallet = await client.createHDWallet(
        { mnemonic: MNEMONIC, accountName: "Main" },
        PASSWORD,
    );
    const signerId: string = wallet.getSigner().getId();
    const keyfile: IWalletKeyfile = {
        ...(await client.exportWalletKeyfile(wallet.getId(), PASSWORD)),
        encryptedAccounts: await encryptKeyfileAccounts({
            accounts: [{ name: "Imported", index: 1 }],
            nextDerivationIndex: 8,
        }),
    };
    const cases = [
        { method: "updateSigner", expectedNextIndex: 1 },
        { method: "saveAccounts", expectedNextIndex: 8 },
    ] as const;

    for (const { method, expectedNextIndex } of cases) {
        const error = new Error(`${method} rejected`);
        t.mock.method(
            StorageManager,
            method,
            async () => {
                throw error;
            },
            { times: 1 },
        );

        await assert.rejects(
            client.importKeyfileAccounts(keyfile, PASSWORD),
            (reason: unknown) => reason === error,
        );

        assert.deepEqual(accountIndexes(wallet.getAccounts()), [0]);
        assert.equal(
            (await StorageManager.getAccountsBySignerId(signerId)).length,
            1,
        );
        assert.equal(wallet.getNextDerivationIndex(), expectedNextIndex);
        assert.equal(
            (await StorageManager.getSigner(signerId)).nextDerivationIndex,
            expectedNextIndex,
        );
    }

    await client.importKeyfileAccounts(keyfile, PASSWORD);

    assert.deepEqual(accountIndexes(wallet.getAccounts()), [0, 1]);
    assert.equal(wallet.getNextDerivationIndex(), 8);
});

test("derivation and keyfile imports enforce the stored account limit", async () => {
    const client: Client = await createClient();
    const wallet: Wallet = await client.createHDWallet(
        { mnemonic: MNEMONIC, accountName: "Main" },
        PASSWORD,
    );
    const signerId: string = wallet.getSigner().getId();
    const keyfile: IWalletKeyfile = await client.exportWalletKeyfile(
        wallet.getId(),
        PASSWORD,
    );
    const source: IWalletKeyfile = {
        ...keyfile,
        encryptedAccounts: await encryptKeyfileAccounts([
            { name: "Extra", index: 1 },
            { name: "Too many", index: 2 },
        ]),
    };

    const storedAccounts = Array.from(
        { length: MAX_KEYFILE_ACCOUNTS - 1 },
        (_, offset) => {
            const index: number = offset + 3;
            return {
                id: `existing-${index}`,
                signerId,
                name: `Account ${index}`,
                index,
                fingerprint: index.toString(16).padStart(64, "0"),
                createdAt: Date.now(),
                hidden: true,
            };
        },
    );
    await AccountsStorageRepository.getInstance().saveAccounts(storedAccounts);

    const limitError: RegExp = new RegExp(
        `Wallet must contain ${MAX_KEYFILE_ACCOUNTS} accounts or less`,
    );
    await assert.rejects(
        () => client.deriveAccount(wallet.getId(), "Extra", PASSWORD),
        limitError,
    );
    assert.equal(wallet.getAccounts().length, 1);

    await StorageManager.deleteAccount(
        storedAccounts[storedAccounts.length - 1].id,
    );
    client.closeWallet(wallet.getId());

    await WalletOperationGuardService.getInstance().runWalletAction(
        WalletAction.DERIVE_ACCOUNT,
        signerId,
        async () => {
            await assert.rejects(
                () =>
                    client.importKeyfileAccounts(source, PASSWORD, {
                        accountIndexes: [1],
                    }),
                WalletActionInProgressError,
            );
        },
    );

    const imported: IKeyfileAccountsImportResult =
        await client.importKeyfileAccounts(source, PASSWORD, {
            accountIndexes: [1],
        });
    assert.equal(imported.importedAccountIds.length, 1);
    assert.equal(
        (await StorageManager.getAccountsBySignerId(signerId)).length,
        MAX_KEYFILE_ACCOUNTS,
    );

    await assert.rejects(
        () =>
            client.importKeyfileAccounts(source, PASSWORD, { accountIndexes: [2] }),
        limitError,
    );
    const remaining = await StorageManager.getAccountsBySignerId(signerId);
    assert.equal(remaining.length, MAX_KEYFILE_ACCOUNTS);
    assert.equal(remaining.some((account) => account.index === 2), false);
});

test("keyfile imports preserve storage when an open wallet exceeds its account limit", async (t) => {
    const client: Client = await createClient();
    const wallet: Wallet = await client.createHDWallet(
        { mnemonic: MNEMONIC, accountName: "Main" },
        PASSWORD,
    );
    const signerId: string = wallet.getSigner().getId();
    const keyfile: IWalletKeyfile = await client.exportWalletKeyfile(
        wallet.getId(),
        PASSWORD,
    );
    const source: IWalletKeyfile = {
        ...keyfile,
        encryptedAccounts: await encryptKeyfileAccounts([
            { name: "Extra", index: 1 },
        ]),
    };
    const root: Account = wallet.getAccounts()[0];
    const existingAccounts: Account[] = Array.from(
        { length: MAX_KEYFILE_ACCOUNTS - 1 },
        (_, offset) => {
            const index: number = offset + 2;
            const account = new Account({
                id: `memory-only-${index}`,
                name: `Account ${index}`,
                index,
                address: root.getAddress(),
                publicKey: root.getPublicKey(),
            });
            account.setHidden(true);

            return account;
        },
    );
    const lastAccount: Account = existingAccounts[existingAccounts.length - 1];

    wallet.addAccounts(existingAccounts.slice(0, -1));

    const saveAccounts = StorageManager.saveAccounts;
    const write = t.mock.method(
        StorageManager,
        "saveAccounts",
        async (...args: Parameters<typeof saveAccounts>) => {
            await saveAccounts(...args);
            wallet.addAccounts([lastAccount]);
        },
    );
    const limitError: RegExp = new RegExp(
        `Wallet must contain ${MAX_KEYFILE_ACCOUNTS} accounts or less`,
    );

    await assert.rejects(
        () => client.importKeyfileAccounts(source, PASSWORD),
        limitError,
    );

    assert.equal(write.mock.callCount(), 1);
    assert.equal(wallet.getHiddenAccounts().length, MAX_KEYFILE_ACCOUNTS - 1);
    assert.equal(
        (await StorageManager.getAccountsBySignerId(signerId)).length,
        1,
    );

    await assert.rejects(
        () => client.importKeyfileAccounts(source, PASSWORD),
        limitError,
    );

    assert.equal(write.mock.callCount(), 1);
    assert.equal(
        (await StorageManager.getAccountsBySignerId(signerId)).length,
        1,
    );

    write.mock.restore();
    client.closeWallet(wallet.getId());

    const imported: IKeyfileAccountsImportResult =
        await client.importKeyfileAccounts(source, PASSWORD);

    assert.equal(imported.importedAccountIds.length, 1);
    assert.equal(
        (await StorageManager.getAccountsBySignerId(signerId)).length,
        2,
    );
});

test("a legacy account with an overlong name can still be opened and exported", async () => {
    const manager = new WalletManager();
    const wallet: Wallet = await manager.createPrivateKey(
        "Main",
        createPkProvider(KeysManager.generateRandomKey()),
    );
    const accountId: string = wallet.getAccounts()[0].getId();
    const legacyName: string = "x".repeat(MAX_KEYFILE_ACCOUNT_NAME_LENGTH + 1);
    await StorageManager.updateAccount(accountId, { name: legacyName });

    const restoredManager = new WalletManager();
    const restored: Wallet = await restoredManager.open(
        wallet.getSigner().getId(),
        passwordProvider,
    );
    assert.equal(restored.getAccount(accountId).getName(), legacyName);

    const keyfile: IWalletKeyfile = await exportKeyfile(restored);
    const encryptedAccounts = await CryptoService.decryptWithPassword(
        keyfile.encryptedAccounts,
        PASSWORD,
    );
    assert.deepEqual(JSON.parse(encryptedAccounts), [
        { name: legacyName, index: null },
    ]);
    await assert.rejects(() => readKeyfileAccounts(keyfile), InvalidKeyfileError);

    await assert.rejects(
        () => restoredManager.renameAccount(restored.getId(), accountId, " "),
        /Account name is required/,
    );
    assert.equal((await StorageManager.getAccount(accountId)).name, legacyName);

    const validName: string =
        "x".repeat(MAX_KEYFILE_ACCOUNT_NAME_LENGTH - 1) + ":";
    await restoredManager.renameAccount(restored.getId(), accountId, validName);

    await assert.rejects(
        () =>
            restoredManager.renameAccount(
                restored.getId(),
                accountId,
                undefined as unknown as string,
            ),
        /Account name is required/,
    );
    restored.updateAccount(accountId, {});
    restored.updateAccount(accountId, { name: undefined });

    assert.equal(restored.getAccount(accountId).getName(), validName);
    assert.equal((await StorageManager.getAccount(accountId)).name, validName);

    const correctedKeyfile: IWalletKeyfile = await exportKeyfile(restored);
    assert.deepEqual(await readKeyfileAccounts(correctedKeyfile), [
        { name: validName, index: null },
    ]);

    await restoredManager.delete(restored.getId());
    const imported: Wallet = await importKeyfile(restoredManager, correctedKeyfile);
    assert.equal(imported.getAccounts()[0].getName(), validName);
});

test("selected legacy keyfile accounts preserve the index of unselected accounts", async () => {
    console.log("\n=== SELECTED ACCOUNTS IMPORT ===");

    const walletManager = new WalletManager();

    const wallet: Wallet = await walletManager.createHD(
        { accountName: "Main", index: 9 },
        hdSecretProvider,
    );
    const { accountId } = await walletManager.deriveAccount(
        wallet.getId(),
        "Hidden account",
        passwordProvider,
    );
    await walletManager.hideAccount(wallet.getId(), accountId);

    const exported: IWalletKeyfile = await exportKeyfile(wallet);
    const keyfile: IWalletKeyfile = {
        ...exported,
        encryptedAccounts: await encryptKeyfileAccounts(
            await readKeyfileAccounts(exported),
        ),
    };

    await walletManager.delete(wallet.getId());

    const imported: Wallet = await importKeyfile(
        walletManager,
        keyfile,
        PASSWORD,
        { accountIndexes: [9] },
    );

    console.log("    Imported accounts:", snapshotAccounts(imported));

    assert.deepEqual(accountIndexes(imported.getAccounts()), [9]);
    assert.deepEqual(imported.getHiddenAccounts(), []);
    assert.equal(imported.getNextDerivationIndex(), 11);
    assert.equal((await StorageManager.getAccounts()).length, 1);

    const { account } = await walletManager.deriveAccount(
        imported.getId(),
        "Next account",
        passwordProvider,
    );

    assert.equal(account.getIndex(), 11);
});

test("importing an already stored keyfile is rejected as a duplicate", async () => {
    console.log("\n=== DUPLICATE KEYFILE IMPORT ===");

    const walletManager = new WalletManager();

    const wallet: Wallet = await walletManager.createPrivateKey(
        "Main",
        createPkProvider(KeysManager.generateRandomKey()),
    );

    const keyfile: IWalletKeyfile = await exportKeyfile(wallet);

    await assert.rejects(
        () => importKeyfile(walletManager, keyfile),
        DuplicateWalletError,
    );

    assert.equal((await StorageManager.getSigners()).length, 1);
    assert.equal((await StorageManager.getAccounts()).length, 1);
});

test("keyfile accounts are not merged into a wallet with a different root HD path", async () => {
    console.log("\n=== KEYFILE ACCOUNTS WITH A DIFFERENT ROOT HD PATH ===");

    const walletManager = new WalletManager();

    await walletManager.createHD({ accountName: "Main" }, hdSecretProvider);

    const keyfile: IWalletKeyfile = await exportCustomPathKeyfile();

    const preview = await previewKeyfileImport(keyfile);

    console.log("    Preview existing signer:", preview.existingSignerId);

    assert.equal(preview.existingSignerId, null);

    await assert.rejects(
        () => createKeyfileAccounts(keyfile),
        KeyfileWalletNotFoundError,
    );

    assert.equal((await StorageManager.getAccounts()).length, 1);
});

test("a keyfile with a different root HD path is imported as a separate wallet that signs for its addresses", async () => {
    console.log("\n=== KEYFILE WITH A DIFFERENT ROOT HD PATH AS A NEW WALLET ===");

    const walletManager = new WalletManager();

    await walletManager.createHD({ accountName: "Main" }, hdSecretProvider);

    const imported: Wallet = await importKeyfile(
        walletManager,
        await exportCustomPathKeyfile(),
    );

    const [importedAccount] = imported.getAccounts();

    assert.equal((await StorageManager.getSigners()).length, 2);
    assert.equal(await isSignedByShownKey(imported, importedAccount), true);

    const reopened: Wallet = await new WalletManager().open(
        imported.getSigner().getId(),
        passwordProvider,
    );

    const [reopenedAccount] = reopened.getAccounts();

    console.log("    Address before reopen:", importedAccount.getAddress());
    console.log("    Address after reopen:", reopenedAccount.getAddress());

    assert.equal(reopenedAccount.getAddress(), importedAccount.getAddress());
    assert.equal(await isSignedByShownKey(reopened, reopenedAccount), true);
});

test("a legacy fingerprint still points a same-path keyfile to the stored wallet", async () => {
    console.log("\n=== LEGACY FINGERPRINT WITH THE SAME ROOT HD PATH ===");

    const walletManager = new WalletManager();

    const { wallet, keyfile } =
        await createHDWalletWithMissingAccount(walletManager);

    await storeLegacyFingerprint(wallet);

    const preview = await previewKeyfileImport(keyfile);

    assert.equal(preview.existingSignerId, wallet.getSigner().getId());

    const importedAccounts: Account[] = await createKeyfileAccounts(keyfile, {
        accountIndexes: [1],
    });

    assert.deepEqual(accountIndexes(importedAccounts), [1]);
});

test("a legacy fingerprint does not merge a keyfile with a different root HD path", async () => {
    console.log("\n=== LEGACY FINGERPRINT WITH A DIFFERENT ROOT HD PATH ===");

    const walletManager = new WalletManager();

    const wallet: Wallet = await walletManager.createHD(
        { accountName: "Main" },
        hdSecretProvider,
    );

    await storeLegacyFingerprint(wallet);

    const keyfile: IWalletKeyfile = await exportCustomPathKeyfile();

    const preview = await previewKeyfileImport(keyfile);

    assert.equal(preview.existingSignerId, null);

    await assert.rejects(
        () => createKeyfileAccounts(keyfile),
        KeyfileWalletNotFoundError,
    );

    assert.equal((await StorageManager.getAccounts()).length, 1);
});

test("a legacy fingerprint lets a keyfile with a different root HD path be imported as a new wallet", async () => {
    console.log("\n=== LEGACY FINGERPRINT AND A NEW WALLET ON ANOTHER ROOT HD PATH ===");

    const walletManager = new WalletManager();

    const wallet: Wallet = await walletManager.createHD(
        { accountName: "Main" },
        hdSecretProvider,
    );

    await storeLegacyFingerprint(wallet);

    const imported: Wallet = await importKeyfile(
        walletManager,
        await exportCustomPathKeyfile(),
    );

    const signers = await StorageManager.getSigners();

    console.log("    Signers in storage:", signers.length);

    assert.equal(signers.length, 2);
    assert.notEqual(imported.getSigner().getId(), wallet.getSigner().getId());
});

test("a legacy wallet on a custom root HD path is matched only by that path", async () => {
    console.log("\n=== LEGACY FINGERPRINT ON A CUSTOM ROOT HD PATH ===");

    const walletManager = new WalletManager();

    const keyfile: IWalletKeyfile = await exportCustomPathKeyfile();

    const customPathWallet: Wallet = await importKeyfile(walletManager, keyfile);

    const signerId: string = customPathWallet.getSigner().getId();

    await storeLegacyFingerprint(customPathWallet);

    await assert.rejects(
        () => importKeyfile(walletManager, keyfile),
        DuplicateWalletError,
    );

    const defaultPathWallet: Wallet = await walletManager.createHD(
        { accountName: "Main" },
        hdSecretProvider,
    );

    assert.equal((await StorageManager.getSigners()).length, 2);

    await new WalletManager().open(signerId, passwordProvider);

    const { fingerprint } = await StorageManager.getSigner(signerId);

    console.log(
        "    Upgraded to the custom path fingerprint:",
        fingerprint !== defaultPathWallet.getSigner().getFingerprint(),
    );

    assert.equal(
        fingerprint,
        await KeyFingerprintService.fromHDSecret(MNEMONIC, createCustomHDPath()),
    );
    assert.notEqual(fingerprint, defaultPathWallet.getSigner().getFingerprint());
});

test("opening a legacy HD wallet through the client reports the fingerprint upgrade once", async () => {
    console.log("\n=== LEGACY FINGERPRINT UPGRADE EVENT ===");

    const { client, upgradedWalletIds } = await createUpgradeTrackingClient();

    const created: Wallet = await client.createHDWallet(
        { mnemonic: MNEMONIC, accountName: "Main" },
        PASSWORD,
    );

    const signerId: string = created.getSigner().getId();

    await storeLegacyFingerprint(created);
    client.closeWallet(created.getId());

    const upgraded: Wallet = await client.openWallet(signerId, PASSWORD);
    client.closeWallet(upgraded.getId());

    const reopened: Wallet = await client.openWallet(signerId, PASSWORD);
    client.closeWallet(reopened.getId());

    console.log("    Upgrade events:", upgradedWalletIds.length);

    assert.deepEqual(upgradedWalletIds, [upgraded.getId()]);
    assert.equal(
        (await StorageManager.getSigner(signerId)).fingerprint,
        upgraded.getSigner().getFingerprint(),
    );
});

test("opening an already open wallet is rejected before its legacy fingerprint is upgraded", async () => {
    console.log("\n=== OPEN AN ALREADY OPEN LEGACY WALLET ===");

    const { client, upgradedWalletIds } = await createUpgradeTrackingClient();

    const created: Wallet = await client.createHDWallet(
        { mnemonic: MNEMONIC, accountName: "Main" },
        PASSWORD,
    );

    const signerId: string = created.getSigner().getId();
    const legacyFingerprint: string = await storeLegacyFingerprint(created);

    await assert.rejects(
        () => client.openWallet(signerId, PASSWORD),
        /already open/,
    );

    console.log(
        "    Open wallets:",
        client.getWalletManager().getAll().length,
    );

    assert.equal(client.getWalletManager().getAll().length, 1);
    assert.deepEqual(upgradedWalletIds, []);
    assert.equal(
        (await StorageManager.getSigner(signerId)).fingerprint,
        legacyFingerprint,
    );

    client.closeWallet(created.getId());
});

test("concurrent opens of a legacy wallet open it once and report the upgrade once", async () => {
    console.log("\n=== CONCURRENT OPEN OF A LEGACY WALLET ===");

    const { client, upgradedWalletIds } = await createUpgradeTrackingClient();

    const created: Wallet = await client.createHDWallet(
        { mnemonic: MNEMONIC, accountName: "Main" },
        PASSWORD,
    );

    const signerId: string = created.getSigner().getId();

    await storeLegacyFingerprint(created);
    client.closeWallet(created.getId());

    const results: PromiseSettledResult<Wallet>[] = await Promise.allSettled([
        client.openWallet(signerId, PASSWORD),
        client.openWallet(signerId, PASSWORD),
    ]);

    const openedWallets: Wallet[] = results
        .filter(
            (result): result is PromiseFulfilledResult<Wallet> =>
                result.status === "fulfilled",
        )
        .map((result: PromiseFulfilledResult<Wallet>) => result.value);

    console.log("    Fulfilled opens:", openedWallets.length);
    console.log("    Upgrade events:", upgradedWalletIds.length);

    assert.equal(openedWallets.length, 1);

    const [opened] = openedWallets;

    assert.equal(client.getWalletManager().getAll().length, 1);
    assert.deepEqual(upgradedWalletIds, [opened.getId()]);
    assert.equal(
        (await StorageManager.getSigner(signerId)).fingerprint,
        opened.getSigner().getFingerprint(),
    );

    client.closeWallet(opened.getId());
});

test("opening a private key wallet through the client keeps its fingerprint and reports no upgrade", async () => {
    console.log("\n=== PRIVATE KEY WALLET OPEN WITHOUT UPGRADE ===");

    const { client, upgradedWalletIds } = await createUpgradeTrackingClient();

    const created: Wallet = await client.createPrivateKeyWallet(
        { privateKey: KeysManager.generateRandomKey(), accountName: "Main" },
        PASSWORD,
    );

    const signerId: string = created.getSigner().getId();
    const { fingerprint: storedFingerprint } =
        await StorageManager.getSigner(signerId);

    client.closeWallet(created.getId());

    const opened: Wallet = await client.openWallet(signerId, PASSWORD);

    console.log("    Upgrade events:", upgradedWalletIds.length);

    assert.deepEqual(upgradedWalletIds, []);
    assert.equal(opened.getSigner().getFingerprint(), storedFingerprint);
    assert.equal(
        (await StorageManager.getSigner(signerId)).fingerprint,
        storedFingerprint,
    );

    client.closeWallet(opened.getId());
});

const createDeferred = (): { promise: Promise<void>; resolve: () => void } => {
    let resolve!: () => void;

    const promise: Promise<void> = new Promise<void>((complete) => {
        resolve = complete;
    });

    return { promise, resolve };
};

const walletActionConflict = (
    wallet: Wallet,
    action: WalletAction,
): ((error: unknown) => boolean) => {
    return (error: unknown): boolean =>
        error instanceof WalletActionInProgressError &&
        error.action === action &&
        error.signerId === wallet.getSigner().getId();
};

type TWalletChangeStorageMethod =
    | "saveAccount"
    | "updateAccount"
    | "deleteAccount"
    | "saveAccounts"
    | "deleteSigner";

interface IWalletChangeContext {
    client: Client;
    walletId: string;
    accountId: string;
    hiddenAccountId: string;
    keyfile: IWalletKeyfile;
}

interface IWalletChangeTestCase {
    name: string;
    storageMethod: TWalletChangeStorageMethod;
    change: (context: IWalletChangeContext) => Promise<unknown>;
}

const walletChanges: IWalletChangeTestCase[] = [
    {
        name: "account derivation",
        storageMethod: "saveAccount",
        change: ({ client, walletId }) =>
            client.deriveAccount(walletId, "New account", PASSWORD),
    },
    {
        name: "account rename",
        storageMethod: "updateAccount",
        change: ({ client, walletId, accountId }) =>
            client.renameAccount(walletId, accountId, "Renamed"),
    },
    {
        name: "account removal",
        storageMethod: "deleteAccount",
        change: ({ client, walletId, accountId }) =>
            client.removeAccount(walletId, accountId),
    },
    {
        name: "account hide",
        storageMethod: "updateAccount",
        change: ({ client, walletId, accountId }) =>
            client.hideAccount(walletId, accountId),
    },
    {
        name: "account unhide",
        storageMethod: "updateAccount",
        change: ({ client, walletId, hiddenAccountId }) =>
            client.unhideAccount(walletId, hiddenAccountId),
    },
    {
        name: "keyfile accounts import",
        storageMethod: "saveAccounts",
        change: ({ client, keyfile }) =>
            client.importKeyfileAccounts(keyfile, PASSWORD, {
                accountIndexes: [2],
            }),
    },
    {
        name: "wallet removal",
        storageMethod: "deleteSigner",
        change: ({ client, walletId }) => client.removeWallet(walletId),
    },
];

for (const { name, storageMethod, change } of walletChanges) {
    test(`wallet keyfile export and ${name} reject overlapping operations`, async (t) => {
        const client: Client = await createClient();
        const wallet: Wallet = await client.createHDWallet(
            { mnemonic: MNEMONIC, accountName: "Main" },
            PASSWORD,
        );
        const walletId: string = wallet.getId();
        const { accountId } = await client.deriveAccount(
            walletId,
            "Second",
            PASSWORD,
        );
        const { accountId: missingAccountId } = await client.deriveAccount(
            walletId,
            "Third",
            PASSWORD,
        );
        const { accountId: hiddenAccountId } = await client.deriveAccount(
            walletId,
            "Fourth",
            PASSWORD,
        );
        await client.hideAccount(walletId, hiddenAccountId);

        const keyfile: IWalletKeyfile = await client.exportWalletKeyfile(
            walletId,
            PASSWORD,
        );
        await client.removeAccount(walletId, missingAccountId);

        const context: IWalletChangeContext = {
            client,
            walletId,
            accountId,
            hiddenAccountId,
            keyfile,
        };
        const passwordCheck = createDeferred();
        const isPasswordValid = wallet.isPasswordValid.bind(wallet);

        t.mock.method(
            wallet,
            "isPasswordValid",
            async (provider: SecretsProvider) => {
                await passwordCheck.promise;

                return isPasswordValid(provider);
            },
            { times: 1 },
        );

        const exporting = client.exportWalletKeyfile(walletId, PASSWORD);

        try {
            await assert.rejects(
                () => change(context),
                walletActionConflict(wallet, WalletAction.EXPORT_KEYFILE),
            );
            assert.equal(client.getWalletManager().get(walletId), wallet);
        } finally {
            passwordCheck.resolve();
            await exporting;
        }

        const enteredStorage = createDeferred();
        const releaseStorage = createDeferred();
        const storageOperation = StorageManager[storageMethod];

        t.mock.method(
            StorageManager,
            storageMethod,
            async (...args: unknown[]) => {
                enteredStorage.resolve();
                await releaseStorage.promise;

                return Reflect.apply(storageOperation, StorageManager, args);
            },
            { times: 1 },
        );

        const changing = change(context);

        try {
            await Promise.race([
                enteredStorage.promise,
                changing.then(() =>
                    assert.fail(
                        "Wallet change completed before entering storage",
                    ),
                ),
            ]);
            await assert.rejects(
                () => client.exportWalletKeyfile(walletId, PASSWORD),
                walletActionConflict(wallet, WalletAction.UPDATE_WALLET),
            );
            await assert.rejects(
                () => exportKeyfile(wallet),
                walletActionConflict(wallet, WalletAction.UPDATE_WALLET),
            );
        } finally {
            releaseStorage.resolve();
            await changing;
        }

        if (storageMethod === "deleteSigner") {
            assert.equal(client.isWalletOpen(walletId), false);
            await assert.rejects(
                () => client.exportWalletKeyfile(walletId, PASSWORD),
                { message: "Client.exportWalletKeyfile: unknown wallet id" },
            );
            await exportKeyfile(wallet);
        } else {
            await client.exportWalletKeyfile(walletId, PASSWORD);
        }
    });
}

test("parallel wallet keyfile exports keep other wallets independent", async (t) => {
    const client: Client = await createClient();
    const wallet: Wallet = await client.createHDWallet(
        { mnemonic: MNEMONIC, accountName: "Main" },
        PASSWORD,
    );
    const otherWallet: Wallet = await client.createHDWallet(
        { mnemonic: MnemonicService.generateMnemonic(), accountName: "Other" },
        PASSWORD,
    );
    const walletId: string = wallet.getId();
    const accountId: string = wallet.getAccounts()[0].getId();
    const bothChecksStarted = createDeferred();
    const firstCheck = createDeferred();
    const secondCheck = createDeferred();
    const isPasswordValid = wallet.isPasswordValid.bind(wallet);
    let checks: number = 0;

    t.mock.method(
        wallet,
        "isPasswordValid",
        async (provider: SecretsProvider) => {
            const check = checks++ === 0 ? firstCheck : secondCheck;

            if (checks === 2) {
                bothChecksStarted.resolve();
            }

            await check.promise;

            return isPasswordValid(provider);
        },
        { times: 2 },
    );

    const firstExport = client.exportWalletKeyfile(walletId, PASSWORD);
    const secondExport = client.exportWalletKeyfile(walletId, PASSWORD);
    const exports = [firstExport, secondExport];

    try {
        await Promise.race([
            bothChecksStarted.promise,
            Promise.race(exports).then(() =>
                assert.fail(
                    "Export finished before both password checks started",
                ),
            ),
        ]);


        const removing = client.removeWallet(walletId);
        const deriving = client.deriveAccount(
            otherWallet.getId(),
            "Other 2",
            PASSWORD,
        );

        await Promise.all([
            assert.rejects(
                removing,
                walletActionConflict(wallet, WalletAction.EXPORT_KEYFILE),
            ),
            deriving,
        ]);
        await client.exportWalletKeyfile(otherWallet.getId(), PASSWORD);

        firstCheck.resolve();
        await Promise.race(exports);

        await assert.rejects(
            () => client.renameAccount(walletId, accountId, "Renamed"),
            walletActionConflict(wallet, WalletAction.EXPORT_KEYFILE),
        );
    } finally {
        firstCheck.resolve();
        secondCheck.resolve();
        await Promise.allSettled(exports);
    }

    await Promise.all(exports);
    await client.renameAccount(walletId, accountId, "Renamed");
    assert.equal(wallet.getAccount(accountId).getName(), "Renamed");
});

test("keyfile accounts import holds the wallet scope until publishing accounts", async (t) => {
    const client: Client = await createClient();
    const wallet: Wallet = await client.createHDWallet(
        { mnemonic: MNEMONIC, accountName: "Main" },
        PASSWORD,
    );
    const walletId: string = wallet.getId();
    const { accountId } = await client.deriveAccount(
        walletId,
        "Second",
        PASSWORD,
    );
    const keyfile: IWalletKeyfile = await client.exportWalletKeyfile(
        walletId,
        PASSWORD,
    );
    await client.removeAccount(walletId, accountId);

    const persisted = createDeferred();
    const releaseImport = createDeferred();
    const saveAccounts = StorageManager.saveAccounts;

    t.mock.method(
        StorageManager,
        "saveAccounts",
        async (...args: Parameters<typeof saveAccounts>) => {
            await saveAccounts(...args);
            persisted.resolve();
            await releaseImport.promise;
        },
        { times: 1 },
    );

    const importing = client.importKeyfileAccounts(keyfile, PASSWORD, {
        accountIndexes: [1],
    });

    try {
        await Promise.race([
            persisted.promise,
            importing.then(() =>
                assert.fail("Import completed before publication"),
            ),
        ]);
        assert.deepEqual(accountIndexes(wallet.getAccounts()), [0]);
        await assert.rejects(
            () => client.exportWalletKeyfile(walletId, PASSWORD),
            walletActionConflict(wallet, WalletAction.UPDATE_WALLET),
        );
        await assert.rejects(
            () => wallet.deriveAccount({ name: "Concurrent" }, passwordProvider),
            walletActionConflict(wallet, WalletAction.SAVE_ACCOUNTS),
        );
    } finally {
        releaseImport.resolve();
        await importing;
    }

    const exported: IWalletKeyfile = await client.exportWalletKeyfile(
        walletId,
        PASSWORD,
    );
    const accounts: IKeyfileWalletAccount[] = await readKeyfileAccounts(exported);
    assert.deepEqual(accounts.map((account) => account.index), [0, 1]);
});

test("keyfile export guards standalone wallet mutations and serialization", async (t) => {
    const wallet: Wallet = await Wallet.createHD(
        {
            pathOptions: { index: 0 },
            accountOptions: { name: "Main" },
        },
        hdSecretProvider,
    );
    const { accountId, account } = await wallet.deriveAccount(
        { name: "Second" },
        passwordProvider,
    );
    const { accountId: hiddenAccountId } = await wallet.deriveAccount(
        { name: "Third" },
        passwordProvider,
    );
    wallet.hideAccount(hiddenAccountId);

    const releaseEncryption = createDeferred();
    const encryptWithPassword =
        CryptoService.encryptWithPassword.bind(CryptoService);

    t.mock.method(
        CryptoService,
        "encryptWithPassword",
        async (...args: Parameters<typeof CryptoService.encryptWithPassword>) => {
            await releaseEncryption.promise;

            return encryptWithPassword(...args);
        },
        { times: 1 },
    );

    const serializing = KeyfileSerializer.serializeWallet(
        wallet,
        passwordProvider,
    );
    const conflict = walletActionConflict(wallet, WalletAction.EXPORT_KEYFILE);

    try {
        await assert.rejects(
            () => wallet.deriveAccount({ name: "Fourth" }, passwordProvider),
            conflict,
        );
        assert.throws(() => wallet.addAccounts([account]), conflict);
        assert.throws(
            () => wallet.updateAccount(accountId, { name: "New" }),
            conflict,
        );
        assert.throws(() => wallet.removeAccount(accountId), conflict);
        assert.throws(() => wallet.hideAccount(accountId), conflict);
        assert.throws(() => wallet.unhideAccount(hiddenAccountId), conflict);
    } finally {
        releaseEncryption.resolve();
        await serializing;
    }

    wallet.updateAccount(accountId, { name: "New" });
    assert.equal(wallet.getAccount(accountId).getName(), "New");

    const deriving = wallet.deriveAccount(
        { name: "Fourth" },
        passwordProvider,
    );

    try {
        await assert.rejects(
            () => exportKeyfile(wallet),
            walletActionConflict(wallet, WalletAction.UPDATE_WALLET),
        );
    } finally {
        await deriving;
    }

    await exportKeyfile(wallet);
});

test("keyfile export conflicts with imports into a closed wallet by signer id", async (t) => {
    const walletManager = new WalletManager();
    const { wallet, keyfile } =
        await createHDWalletWithMissingAccount(walletManager);
    const signerId: string = wallet.getSigner().getId();

    walletManager.remove(wallet.getId());

    const restoredWallet: Wallet = await walletManager.open(
        signerId,
        passwordProvider,
    );
    assert.notEqual(restoredWallet.getId(), wallet.getId());
    walletManager.remove(restoredWallet.getId());

    const { payload, secretProvider }: IKeyfileAccountsImportPlan =
        await WalletImportService.prepareKeyfileAccountsImport(
            keyfile,
            passwordProvider,
            { accountIndexes: [1] },
        );
    const releasePasswordCheck = createDeferred();
    const isPasswordValid = restoredWallet.isPasswordValid.bind(restoredWallet);

    t.mock.method(
        restoredWallet,
        "isPasswordValid",
        async (provider: SecretsProvider) => {
            await releasePasswordCheck.promise;

            return isPasswordValid(provider);
        },
        { times: 1 },
    );

    const exporting = exportKeyfile(restoredWallet);

    try {
        await assert.rejects(
            () =>
                WalletPersistenceService.createAccounts(
                    signerId,
                    payload.accounts,
                    secretProvider,
                ),
            walletActionConflict(wallet, WalletAction.EXPORT_KEYFILE),
        );
    } finally {
        releasePasswordCheck.resolve();
        await exporting;
    }

    const importing = WalletPersistenceService.createAccounts(
        signerId,
        payload.accounts,
        secretProvider,
    );

    try {
        await assert.rejects(
            () => exportKeyfile(wallet),
            walletActionConflict(wallet, WalletAction.UPDATE_WALLET),
        );
    } finally {
        await importing;
    }

    const reopenedWallet: Wallet = await walletManager.open(
        signerId,
        passwordProvider,
    );
    assert.deepEqual(accountIndexes(reopenedWallet.getAccounts()), [0, 1, 2]);
});

test("wallet opening waits for a standalone keyfile accounts import", async (t) => {
    const walletManager = new WalletManager();
    const { wallet, keyfile } =
        await createHDWalletWithMissingAccount(walletManager);
    const signerId: string = wallet.getSigner().getId();

    walletManager.remove(wallet.getId());

    const { payload, secretProvider }: IKeyfileAccountsImportPlan =
        await WalletImportService.prepareKeyfileAccountsImport(
            keyfile,
            passwordProvider,
            { accountIndexes: [1] },
        );
    const enteredStorage = createDeferred();
    const releaseStorage = createDeferred();
    const saveAccounts = StorageManager.saveAccounts;
    t.mock.method(
        StorageManager,
        "saveAccounts",
        async (...args: Parameters<typeof saveAccounts>) => {
            enteredStorage.resolve();
            await releaseStorage.promise;
            await saveAccounts(...args);
        },
        { times: 1 },
    );
    const read = t.mock.method(StorageManager, "getWallet");

    const importing = WalletPersistenceService.createAccounts(
        signerId,
        payload.accounts,
        secretProvider,
    );

    try {
        await Promise.race([
            enteredStorage.promise,
            importing.then(() =>
                assert.fail("Import completed before the write"),
            ),
        ]);

        const opening: Promise<Wallet> = walletManager.open(
            signerId,
            passwordProvider,
        );
        await new Promise<void>((resolve) => setImmediate(resolve));

        const readsBeforeRelease: number = read.mock.callCount();

        releaseStorage.resolve();
        const [reopened] = await Promise.all([opening, importing]);

        assert.equal(readsBeforeRelease, 0);
        assert.deepEqual(accountIndexes(reopened.getAccounts()), [0, 1, 2]);
    } finally {
        releaseStorage.resolve();
        await importing;
    }
});

test("standalone wallet manager deletion and keyfile export exclude each other", async (t) => {
    const walletManager = new WalletManager();
    const wallet: Wallet = await walletManager.createHD(
        { accountName: "Main" },
        hdSecretProvider,
    );
    const walletId: string = wallet.getId();
    const releasePasswordCheck = createDeferred();
    const isPasswordValid = wallet.isPasswordValid.bind(wallet);

    t.mock.method(
        wallet,
        "isPasswordValid",
        async (provider: SecretsProvider) => {
            await releasePasswordCheck.promise;

            return isPasswordValid(provider);
        },
        { times: 1 },
    );

    const exporting = exportKeyfile(wallet);
    const conflict = walletActionConflict(wallet, WalletAction.EXPORT_KEYFILE);

    try {
        await assert.rejects(() => walletManager.delete(walletId), conflict);
        await assert.rejects(
            () => walletManager.deletePersisted(wallet),
            conflict,
        );
        assert.equal(walletManager.get(walletId), wallet);
        assert.equal((await StorageManager.getSigners()).length, 1);
    } finally {
        releasePasswordCheck.resolve();
        await exporting;
    }

    const deleting = walletManager.delete(walletId);

    try {
        await assert.rejects(
            () => exportKeyfile(wallet),
            walletActionConflict(wallet, WalletAction.UPDATE_WALLET),
        );
    } finally {
        await deleting;
    }

    assert.equal(walletManager.get(walletId), null);
    assert.equal((await StorageManager.getSigners()).length, 0);
});

test("failed keyfile exports and wallet changes release their scopes", async (t) => {
    const walletManager = new WalletManager();
    const wallet: Wallet = await walletManager.createHD(
        { accountName: "Main" },
        hdSecretProvider,
    );
    const walletId: string = wallet.getId();
    const accountId: string = wallet.getAccounts()[0].getId();
    const wrongPasswordProvider = new SecretsProvider(() => ({
        password: WRONG_PASSWORD,
    }));

    await assert.rejects(
        () =>
            ExportKeyfileService.exportWalletKeyfile(
                wallet,
                wrongPasswordProvider,
            ),
        InvalidKeyfilePasswordError,
    );
    await walletManager.renameAccount(walletId, accountId, "Renamed");

    t.mock.method(
        CryptoService,
        "encryptWithPassword",
        async () => {
            throw new Error("Encryption rejected");
        },
        { times: 1 },
    );

    await assert.rejects(() => exportKeyfile(wallet), InvalidKeyfileError);
    await walletManager.renameAccount(walletId, accountId, "Renamed again");

    const writeError = new Error("Account storage write rejected");

    t.mock.method(
        StorageManager,
        "updateAccount",
        async () => {
            throw writeError;
        },
        { times: 1 },
    );

    await assert.rejects(
        () => walletManager.renameAccount(walletId, accountId, "New"),
        (error: unknown) => error === writeError,
    );
    await exportKeyfile(wallet);
});

test.afterEach(async () => {
    try {
        await SignersStorageRepository.getInstance().clearAllData();
        await AccountsStorageRepository.getInstance().clearAllData();
    } finally {
        await testClient?.close();
        testClient = undefined;
    }
});
