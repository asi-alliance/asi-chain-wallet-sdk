import Account, {
    TCreateAccountPayload,
    TEditableAccountOptions,
} from "@domains/Account";
import SecretsProvider from "@domains/SecretsProvider";
import ItemManager from "@services/ItemManager";
import KeyDerivationService from "@services/KeyDerivation";
import {
    ensureValid,
    generateRandomId,
    validateAccountName,
    validateWalletAccountCount,
} from "@utils/index";

export interface ICreatedAccountData {
    accountId: string;
    account: Account;
}

export type TBeforeAccountAdd = (created: ICreatedAccountData) => Promise<void>;

export default class AccountManager extends ItemManager<Account> {
    private static orderAccounts(
        accounts: Map<string, Account>,
    ): Map<string, Account> {
        return new Map(
            Array.from(accounts).sort(
                (
                    [, firstAccount]: [string, Account],
                    [, secondAccount]: [string, Account],
                ) =>
                    KeyDerivationService.compareIndexes(
                        firstAccount.getIndex(),
                        secondAccount.getIndex(),
                    ),
            ),
        );
    }

    constructor(accounts: Map<string, Account> = new Map()) {
        super(AccountManager.orderAccounts(accounts));
    }

    private reorder(): void {
        const orderedAccounts: Map<string, Account> =
            AccountManager.orderAccounts(this.items);

        this.clear();
        this.addMany(orderedAccounts);
    }

    public async create(
        payload: TCreateAccountPayload,
        secretProvider: SecretsProvider,
        beforeAdd?: TBeforeAccountAdd,
    ): Promise<ICreatedAccountData> {
        const accountId: string = generateRandomId();
        const account = await Account.create(
            { id: accountId, ...payload },
            secretProvider,
        );

        ensureValid(validateWalletAccountCount(this.items.size + 1), {
            context: "AccountManager.create",
        });

        const created: ICreatedAccountData = { account, accountId };

        if (beforeAdd) {
            await beforeAdd(created);
        }

        this.add(accountId, account);
        this.reorder();

        return created;
    }

    public ensureCanAddAccounts(accounts: Account[]): void {
        const newIds: Set<string> = new Set(
            accounts
                .map((account: Account) => account.getId())
                .filter((id: string) => !this.has(id)),
        );

        if (newIds.size > 0) {
            ensureValid(
                validateWalletAccountCount(this.items.size + newIds.size),
                { context: "AccountManager.addAccounts" },
            );
        }

        for (const account of accounts) {
            if (this.get(account.getId())?.getName() !== account.getName()) {
                ensureValid(validateAccountName(account.getName()), {
                    context: "AccountManager.addAccounts",
                });
            }
        }
    }

    public addAccounts(accounts: Account[]): void {
        this.ensureCanAddAccounts(accounts);

        const entries: [string, Account][] = accounts.map(
            (account: Account) => [account.getId(), account],
        );

        this.addMany(entries);
        this.reorder();
    }

    public update(id: string, payload: TEditableAccountOptions): void {
        const account: Account | null = this.get(id);

        if (!account) {
            console.error("Cannot update missing account");

            return;
        }

        account.update(payload);
    }

    public getAccounts(): Account[] {
        return this.getByFilter((account: Account) => !account.isHidden());
    }

    public getHiddenAccounts(): Account[] {
        return this.getByFilter((account: Account) => account.isHidden());
    }

    public getAllAccounts(): Account[] {
        return this.getAll();
    }

    public getAccountsMap(): Map<string, Account> {
        return new Map(
            this.getAccounts().map((account: Account) => [
                account.getId(),
                account,
            ]),
        );
    }

    public getHiddenAccount(id: string): Account | null {
        const account: Account | null = this.get(id);

        if (!account?.isHidden()) {
            return null;
        }

        return account;
    }

    public getAccount(id: string): Account | null {
        const account: Account | null = this.get(id);

        if (account?.isHidden()) {
            return null;
        }

        return account;
    }
}
