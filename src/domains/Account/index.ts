import type { IReadOptions } from "@services/ReadRateLimiter";
import type { IBalanceData } from "@services/AssetsService";
import { encodeBase16 } from "./../../utils/codec/index";
import Asset, { Assets, DEFAULT_ASSET } from "@domains/Asset";
import SecretsProvider, {
    IHDSecret,
    IPrivateKeyCredentials,
} from "@domains/SecretsProvider";
import WalletsService from "@services/Wallets";
import ApiServiceRegistry from "@domains/ApiServiceRegistry";
import { isPrivateKeySecretData } from "@utils/guards";
import KeyDerivationService from "@services/KeyDerivation";
import type { Address } from "@domains/Wallet";
import { Transaction } from "@domains/Transaction";
import { NetworkId } from "@domains/Network";
import { Pagination } from "@services/GraphqlParser/queryOptions";
import {
    ensureValid,
    generateRandomId,
    validateAccountName,
} from "@utils/index";
import KeysManager from "@services/KeysManager";
import KeyFingerprintService from "@services/KeyFingerprint";
import { HiddenAccountUpdateError } from "@domains/CustomError";

export interface IPortfolioOptions {
    assets?: Assets;
    primaryAsset?: Asset;
}

export interface IAccountOptions {
    id?: string;
    name: string;
    index: number | null;
    address: Address;
    publicKey: Uint8Array;
    portfolioOptions?: IPortfolioOptions;
}

export type TEditableAccountOptions = Partial<Pick<IAccountOptions, "name">>;

export type TCreateAccountPayload = Omit<
    IAccountOptions,
    "address" | "index" | "publicKey"
> & {
    index?: number;
};

export type TImportAccountPayload = TCreateAccountPayload & {
    hidden?: boolean;
};

export interface IAccountRecord {
    id: string;
    signerId: string;
    name: string;
    index: number | null;
    hidden?: boolean;
}

class Account {
    private readonly id: string;
    private readonly index: number | null;
    private readonly address: Address;
    private readonly publicKey: Uint8Array;
    private readonly fingerprint: string;
    private name: string;
    private hidden: boolean = false;
    private assets: Assets;
    private primaryAsset: Asset;

    constructor({
        id,
        name,
        index,
        portfolioOptions,
        address,
        publicKey,
    }: IAccountOptions) {
        this.id = id ?? generateRandomId();
        this.name = name;
        this.index = index;
        this.address = address;
        this.publicKey = publicKey;
        this.fingerprint = KeyFingerprintService.fromPublicKey(publicKey);
        this.assets =
            portfolioOptions?.assets ??
            new Map([[DEFAULT_ASSET.getId(), DEFAULT_ASSET]]);
        this.primaryAsset = portfolioOptions?.primaryAsset ?? DEFAULT_ASSET;
    }

    public getId(): string {
        return this.id;
    }

    public getName(): string {
        return this.name;
    }

    public getIndex(): number | null {
        return this.index;
    }

    public isHidden(): boolean {
        return this.hidden;
    }

    public setHidden(hidden: boolean): void {
        this.hidden = hidden;
    }

    public listAssets(): Asset[] {
        return Array.from(this.assets.values());
    }

    public getAddress(): Address {
        return this.address;
    }

    public getPublicKey(): Uint8Array {
        return this.publicKey;
    }

    public getFingerprint(): string {
        return this.fingerprint;
    }

    public getAsset(id: Asset["id"]): Asset | null {
        return this.assets.get(id) ?? null;
    }

    public registerAsset(asset: Asset): void {
        this.assets.set(asset.getId(), asset);
    }

    public setPrimaryAsset(id: Asset["id"]): void {
        const targetAsset: Asset | undefined = this.assets.get(id);

        if (!targetAsset) {
            console.error("Cannot set primary asset with incorrect id");

            return;
        }

        this.primaryAsset = targetAsset;
    }

    private static async fromSecret(
        accountOptions: TCreateAccountPayload,
        secretProvider: SecretsProvider,
    ): Promise<Account> {
        const secretData: IPrivateKeyCredentials | IHDSecret =
            secretProvider.getSecret();

        if (isPrivateKeySecretData(secretData)) {
            const publicKey: Uint8Array =
                KeysManager.getPublicKeyFromPrivateKey(secretData.privateKey);
            const address: Address = WalletsService.deriveAddressFromPrivateKey(
                secretData.privateKey,
            );

            return new Account({
                ...accountOptions,
                index: null,
                address,
                publicKey,
            });
        }

        if (accountOptions.index !== undefined) {
            secretData.rootHDPath.setIndex(accountOptions.index);
        }

        const privateKey: Uint8Array =
            await KeyDerivationService.deriveKeyFromMnemonic(
                secretData.seed,
                secretData.rootHDPath,
            );

        const publicKey: Uint8Array =
            KeysManager.getPublicKeyFromPrivateKey(privateKey);
        const address: Address =
            WalletsService.deriveAddressFromPrivateKey(privateKey);

        privateKey.fill(0);

        return new Account({
            ...accountOptions,
            index: secretData.rootHDPath.getIndex(),
            address,
            publicKey,
        });
    }

    public static async create(
        accountOptions: TCreateAccountPayload,
        secretProvider: SecretsProvider,
    ): Promise<Account> {
        ensureValid(validateAccountName(accountOptions.name), {
            context: "Account.create",
        });

        return Account.fromSecret(accountOptions, secretProvider);
    }

    public static async restore(
        record: IAccountRecord,
        secretProvider: SecretsProvider,
    ): Promise<Account> {
        const account: Account = await Account.fromSecret(
            {
                id: record.id,
                name: record.name,
                index: record.index ?? undefined,
            },
            secretProvider,
        );

        if (record.hidden) {
            account.setHidden(true);
        }

        return account;
    }

    public update(options: TEditableAccountOptions): void {
        if (this.isHidden()) {
            throw new HiddenAccountUpdateError(this.getId());
        }

        if (options.name === undefined) {
            return;
        }

        ensureValid(validateAccountName(options.name), {
            context: "Account.update",
        });
        this.name = options.name;
    }

    public async getNativeBalance(
        options?: IReadOptions,
    ): Promise<IBalanceData> {
        return ApiServiceRegistry.getInstance().assets.getNativeBalance(
            this.address,
            options,
        );
    }

    // TODO(next-major): Remove this method and the legacy primary asset selection.
    /** @deprecated Use {@link Account.getNativeBalance} instead. */
    public async getBalance(options?: IReadOptions): Promise<IBalanceData> {
        if (
            this.primaryAsset.getId() === DEFAULT_ASSET.getId() &&
            this.primaryAsset.getContractAddress() === null
        ) {
            return this.getNativeBalance(options);
        }

        return ApiServiceRegistry.getInstance().assets.getBalance(
            this.address,
            this.primaryAsset,
            options,
        );
    }

    public async getTransactionsHistory(
        networkId?: NetworkId,
        pagination?: Pagination,
    ): Promise<Transaction[]> {
        return ApiServiceRegistry.getInstance().accountData.getTransactionHistory(
            this.address,
            encodeBase16(this.publicKey),
            pagination,
            networkId,
        );
    }

    public async getPendingDeployTransactions(
        networkId?: NetworkId,
        pagination?: Pagination,
    ): Promise<Transaction[]> {
        return ApiServiceRegistry.getInstance().accountData.getPendingDeployTransactions(
            this.address,
            encodeBase16(this.publicKey),
            pagination,
            networkId,
        );
    }
}

export default Account;
