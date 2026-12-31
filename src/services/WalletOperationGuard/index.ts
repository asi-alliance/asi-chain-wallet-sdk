import type Wallet from "@domains/Wallet";
import { SIGNER_KEY_PREFIX } from "@domains/Signer";
import { ACCOUNT_KEY_PREFIX } from "@utils/constants";
import {
    DuplicateAccountError,
    DuplicateWalletError,
    WalletAction,
    WalletActionInProgressError,
} from "@domains/CustomError";
import ConcurrentOperationGuardService, {
    IOperationScope,
    OperationScopeMode,
} from "@services/ConcurrentOperationGuard";

export interface ISignerOperationOwner {
    signerId: string;
    action?: WalletAction;
}

export interface IAccountOperationOwner extends ISignerOperationOwner {
    accountId: string;
}

export type TWalletOperationOwner =
    | ISignerOperationOwner
    | IAccountOperationOwner;

enum WalletOperationKeyPrefix {
    SCOPE = "WALLET_SCOPE",
    REMOVAL = "WALLET_REMOVAL",
    DERIVATION = "WALLET_DERIVATION",
}

export default class WalletOperationGuardService extends ConcurrentOperationGuardService<TWalletOperationOwner> {
    private static instance: WalletOperationGuardService;

    public static getInstance(): WalletOperationGuardService {
        if (!WalletOperationGuardService.instance) {
            WalletOperationGuardService.instance =
                new WalletOperationGuardService();
        }

        return WalletOperationGuardService.instance;
    }

    private getSignerKey(fingerprint: string): string {
        return `${SIGNER_KEY_PREFIX}:${fingerprint}`;
    }

    private getAccountKey(fingerprint: string): string {
        return `${ACCOUNT_KEY_PREFIX}:${fingerprint}`;
    }

    private getActionKey(action: WalletAction, signerId: string): string {
        if (action === WalletAction.DERIVE_ACCOUNT) {
            return `${WalletAction.SAVE_ACCOUNTS}:${signerId}`;
        }

        return `${action}:${signerId}`;
    }

    private getWalletScopeKey(action: WalletAction, signerId: string): string {
        return `${WalletOperationKeyPrefix.SCOPE}:${action}:${signerId}`;
    }

    private getWalletRemovalKey(walletId: string): string {
        return `${WalletOperationKeyPrefix.REMOVAL}:${walletId}`;
    }

    private getWalletDerivationKey(signerId: string): string {
        return `${WalletOperationKeyPrefix.DERIVATION}:${signerId}`;
    }

    private getWalletScope(
        action: WalletAction,
        signerId: string,
    ): IOperationScope<TWalletOperationOwner> {
        return {
            key: this.getWalletScopeKey(action, signerId),
            mode: OperationScopeMode.SHARED,
            owner: { signerId },
        };
    }

    private ensureWalletScopeIsIdle(
        action: WalletAction,
        signerId: string,
    ): void {
        if (this.hasScopeHolders(this.getWalletScopeKey(action, signerId))) {
            throw new WalletActionInProgressError(action, signerId);
        }
    }

    public ensureWalletMutationAllowed(signerId: string): void {
        this.ensureWalletScopeIsIdle(WalletAction.EXPORT_KEYFILE, signerId);
    }

    public async runWalletMutation<T>(
        signerId: string,
        operation: () => Promise<T>,
    ): Promise<T> {
        this.ensureWalletMutationAllowed(signerId);

        return this.run(
            new Map(),
            () =>
                new WalletActionInProgressError(
                    WalletAction.UPDATE_WALLET,
                    signerId,
                ),
            operation,
            this.getWalletScope(WalletAction.UPDATE_WALLET, signerId),
        );
    }

    public ensureWalletDerivationIsIdle(signerId: string): void {
        if (this.has(this.getWalletDerivationKey(signerId))) {
            throw new WalletActionInProgressError(
                WalletAction.SAVE_ACCOUNTS,
                signerId,
            );
        }
    }

    public async runWalletDerivation<T>(
        signerId: string,
        operation: () => Promise<T>,
    ): Promise<T> {
        this.ensureWalletMutationAllowed(signerId);

        const owner: TWalletOperationOwner | null = this.get(
            this.getActionKey(WalletAction.SAVE_ACCOUNTS, signerId),
        );

        if (owner?.action === WalletAction.SAVE_ACCOUNTS) {
            throw new WalletActionInProgressError(
                WalletAction.SAVE_ACCOUNTS,
                signerId,
            );
        }

        return this.run(
            new Map([[this.getWalletDerivationKey(signerId), { signerId }]]),
            () =>
                new WalletActionInProgressError(
                    WalletAction.SAVE_ACCOUNTS,
                    signerId,
                ),
            operation,
            this.getWalletScope(WalletAction.UPDATE_WALLET, signerId),
        );
    }

    public async runWalletExport<T>(
        signerId: string,
        operation: () => Promise<T>,
    ): Promise<T> {
        if (
            this.hasSharedScopeHolders(
                this.getWalletScopeKey(WalletAction.UPDATE_WALLET, signerId),
            )
        ) {
            throw new WalletActionInProgressError(
                WalletAction.UPDATE_WALLET,
                signerId,
            );
        }

        return this.run(
            new Map(),
            () =>
                new WalletActionInProgressError(
                    WalletAction.EXPORT_KEYFILE,
                    signerId,
                ),
            operation,
            this.getWalletScope(WalletAction.EXPORT_KEYFILE, signerId),
        );
    }

    public ensureWalletNotBeingRemoved(walletId: string): void {
        const owner: TWalletOperationOwner | null = this.get(
            this.getWalletRemovalKey(walletId),
        );

        if (owner !== null) {
            throw new WalletActionInProgressError(
                WalletAction.UPDATE_WALLET,
                owner.signerId,
            );
        }
    }

    public async runWalletRemoval<T>(
        wallet: Wallet,
        operation: () => Promise<T>,
    ): Promise<T> {
        const signerId: string = wallet.getSigner().getId();

        this.ensureWalletMutationAllowed(signerId);

        return this.run(
            new Map([[this.getWalletRemovalKey(wallet.getId()), { signerId }]]),
            () =>
                new WalletActionInProgressError(
                    WalletAction.UPDATE_WALLET,
                    signerId,
                ),
            operation,
            this.getWalletScope(WalletAction.UPDATE_WALLET, signerId),
        );
    }

    private getFingerprintReservations(
        wallet: Wallet,
    ): Map<string, TWalletOperationOwner> {
        const signerId: string = wallet.getSigner().getId();

        const reservations: Map<string, TWalletOperationOwner> = new Map([
            [
                this.getSignerKey(wallet.getSigner().getFingerprint()),
                { signerId },
            ],
        ]);

        for (const account of [
            ...wallet.getAccounts(),
            ...wallet.getHiddenAccounts(),
        ]) {
            reservations.set(this.getAccountKey(account.getFingerprint()), {
                signerId,
                accountId: account.getId(),
            });
        }

        return reservations;
    }

    private createDuplicateError(conflictOwner: TWalletOperationOwner): Error {
        return "accountId" in conflictOwner
            ? new DuplicateAccountError(
                  conflictOwner.signerId,
                  conflictOwner.accountId,
              )
            : new DuplicateWalletError(conflictOwner.signerId);
    }

    public async runWalletCreation<T>(
        wallet: Wallet,
        operation: () => Promise<T>,
    ): Promise<T> {
        return this.run(
            this.getFingerprintReservations(wallet),
            (conflictOwner: TWalletOperationOwner) =>
                this.createDuplicateError(conflictOwner),
            operation,
        );
    }

    public async runWalletAction<T>(
        action: WalletAction,
        signerId: string,
        operation: () => Promise<T>,
    ): Promise<T> {
        const reservations: Map<string, TWalletOperationOwner> = new Map([
            [this.getActionKey(action, signerId), { signerId, action }],
        ]);
        const createConflictError = (): Error =>
            new WalletActionInProgressError(action, signerId);

        if (action === WalletAction.OPEN) {
            return this.run(reservations, createConflictError, () =>
                this.runWhenScopeAvailable(
                    {
                        ...this.getWalletScope(
                            WalletAction.UPDATE_WALLET,
                            signerId,
                        ),
                        mode: OperationScopeMode.EXCLUSIVE,
                    },
                    createConflictError,
                    operation,
                ),
            );
        }

        let scope: IOperationScope<TWalletOperationOwner> | undefined;

        if (
            action === WalletAction.DERIVE_ACCOUNT ||
            action === WalletAction.SAVE_ACCOUNTS
        ) {
            this.ensureWalletMutationAllowed(signerId);
            scope = this.getWalletScope(WalletAction.UPDATE_WALLET, signerId);
        }

        if (action === WalletAction.SAVE_ACCOUNTS) {
            this.ensureWalletDerivationIsIdle(signerId);
        }

        return this.run(
            reservations,
            createConflictError,
            operation,
            scope,
        );
    }
}
