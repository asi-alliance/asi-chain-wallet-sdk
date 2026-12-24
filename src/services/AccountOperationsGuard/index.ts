import { AccountBusyError } from "@domains/CustomError";
import ConcurrentOperationGuardService, {
    OperationScopeMode,
} from "@services/ConcurrentOperationGuard";

const ACCOUNT_VISIBILITY_OPERATION = "accountVisibility";

export default class AccountOperationsGuardService extends ConcurrentOperationGuardService<string> {
    private static instance: AccountOperationsGuardService;

    public static getInstance(): AccountOperationsGuardService {
        if (!AccountOperationsGuardService.instance) {
            AccountOperationsGuardService.instance =
                new AccountOperationsGuardService();
        }

        return AccountOperationsGuardService.instance;
    }

    private getAccountKey(walletId: string, accountId: string): string {
        return `${walletId}:${accountId}`;
    }

    private getVisibilityKey(walletId: string): string {
        return `${walletId}:${ACCOUNT_VISIBILITY_OPERATION}`;
    }

    public ensureAccountIsIdle(walletId: string, accountId: string): void {
        if (this.hasScopeHolders(this.getAccountKey(walletId, accountId))) {
            throw new AccountBusyError(walletId, accountId);
        }
    }

    public ensureVisibilityIsIdle(walletId: string): void {
        const accountId: string | null = this.get(
            this.getVisibilityKey(walletId),
        );

        if (accountId !== null) {
            throw new AccountBusyError(walletId, accountId);
        }
    }

    public runAccountOperation<T>(
        walletId: string,
        accountId: string,
        operation: () => Promise<T>,
    ): Promise<T> {
        return this.run(
            new Map(),
            () => new AccountBusyError(walletId, accountId),
            operation,
            {
                key: this.getAccountKey(walletId, accountId),
                mode: OperationScopeMode.SHARED,
                owner: accountId,
            },
        );
    }

    public runAccountVisibilityOperation<T>(
        walletId: string,
        accountId: string,
        operation: () => Promise<T>,
    ): Promise<T> {
        return this.run(
            new Map([[this.getVisibilityKey(walletId), accountId]]),
            (conflictAccountId: string) =>
                new AccountBusyError(walletId, conflictAccountId),
            operation,
            {
                key: this.getAccountKey(walletId, accountId),
                mode: OperationScopeMode.EXCLUSIVE,
                owner: accountId,
            },
        );
    }
}
