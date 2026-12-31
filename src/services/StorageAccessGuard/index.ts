import { StorageBusyError } from "@domains/CustomError";
import ConcurrentOperationGuardService, {
    OperationScopeMode,
} from "@services/ConcurrentOperationGuard";
import { PERSISTED_STORAGE_LOCK_NAME } from "@config/index";
import { isWebLockScope } from "@utils/guards/storage";

const WEB_LOCK_MODES: Record<OperationScopeMode, LockMode> = {
    [OperationScopeMode.SHARED]: "shared",
    [OperationScopeMode.EXCLUSIVE]: "exclusive",
};

export interface IStorageAccessScope {
    getAccessScopeKey(): string;
    runSharedAccess<T>(operation: () => Promise<T>, wait: boolean): Promise<T>;
    runExclusiveAccess<T>(operation: () => Promise<T>, wait: boolean): Promise<T>;
}

export interface IWebLockStorageAccessScope {
    webLockName: string;
}

export type TStorageAccessScope = IStorageAccessScope | IWebLockStorageAccessScope;

export default class StorageAccessGuard {
    private static readonly processGuard: ConcurrentOperationGuardService =
        new ConcurrentOperationGuardService();
    private static readonly exclusiveFinished: Map<string, Promise<void>> =
        new Map();
    private static defaultScope: TStorageAccessScope | null = null;

    public static setDefaultScope(scope: TStorageAccessScope | null): void {
        StorageAccessGuard.defaultScope = scope;
    }

    private static getLockManager(): LockManager | null {
        return typeof window !== "undefined" &&
            typeof navigator !== "undefined" &&
            navigator.locks
            ? navigator.locks
            : null;
    }

    private static async runWithWebLock<T>(
        lockManager: LockManager,
        lockName: string,
        mode: OperationScopeMode,
        operation: () => Promise<T>,
        wait: boolean = false,
    ): Promise<T> {
        return await lockManager.request(
            lockName,
            { mode: WEB_LOCK_MODES[mode], ifAvailable: !wait },
            (lock: Lock | null): Promise<T> => {
                if (!lock) {
                    throw new StorageBusyError();
                }

                return operation();
            },
        );
    }

    private static runInProcess<T>(
        key: string,
        mode: OperationScopeMode,
        operation: () => Promise<T>,
    ): Promise<T> {
        const hasUnboundConflict: boolean =
            mode === OperationScopeMode.EXCLUSIVE
                ? StorageAccessGuard.processGuard.hasScopeHolders(
                      PERSISTED_STORAGE_LOCK_NAME,
                  )
                : StorageAccessGuard.processGuard.hasExclusiveScope(
                      PERSISTED_STORAGE_LOCK_NAME,
                  );

        if (key !== PERSISTED_STORAGE_LOCK_NAME && hasUnboundConflict) {
            return Promise.reject(new StorageBusyError());
        }

        return StorageAccessGuard.processGuard.run(
            new Map(),
            () => new StorageBusyError(),
            operation,
            {
                key,
                mode,
                owner: key,
            },
        );
    }

    private static getWebLockName(
        scope: TStorageAccessScope | null,
    ): string | null {
        if (isWebLockScope(scope)) {
            return scope.webLockName;
        }

        return scope === null && typeof window !== "undefined"
            ? PERSISTED_STORAGE_LOCK_NAME
            : null;
    }

    private static getScopeKey(scope: TStorageAccessScope | null): string {
        const webLockName = StorageAccessGuard.getWebLockName(scope);
        if (webLockName !== null) {
            return `browser:${webLockName}`;
        }

        return scope && !isWebLockScope(scope)
            ? `${PERSISTED_STORAGE_LOCK_NAME}:${scope.getAccessScopeKey()}`
            : PERSISTED_STORAGE_LOCK_NAME;
    }

    private static runWithScope<T>(
        scope: TStorageAccessScope | null,
        mode: OperationScopeMode,
        operation: () => Promise<T>,
        wait: boolean = false,
    ): Promise<T> {
        if (!scope || isWebLockScope(scope)) {
            return operation();
        }

        return mode === OperationScopeMode.SHARED
            ? scope.runSharedAccess(operation, wait)
            : scope.runExclusiveAccess(operation, wait);
    }

    public static runShared<T>(
        operation: () => Promise<T>,
        scope: TStorageAccessScope | null = StorageAccessGuard.defaultScope,
    ): Promise<T> {
        const lockManager: LockManager | null =
            StorageAccessGuard.getLockManager();

        const webLockName = StorageAccessGuard.getWebLockName(scope);
        if (lockManager && webLockName !== null) {
            return StorageAccessGuard.runWithWebLock(
                lockManager,
                webLockName,
                OperationScopeMode.SHARED,
                operation,
            );
        }

        return StorageAccessGuard.runInProcess(
            StorageAccessGuard.getScopeKey(scope),
            OperationScopeMode.SHARED,
            () =>
                StorageAccessGuard.runWithScope(
                    scope,
                    OperationScopeMode.SHARED,
                    operation,
                ),
        );
    }

    private static getExclusiveFinished(key: string): Promise<void> | undefined {
        return (
            StorageAccessGuard.exclusiveFinished.get(key) ??
            StorageAccessGuard.exclusiveFinished.get(PERSISTED_STORAGE_LOCK_NAME)
        );
    }

    public static async runSharedWhenAvailable<T>(
        operation: () => Promise<T>,
        scope: TStorageAccessScope | null = StorageAccessGuard.defaultScope,
    ): Promise<T> {
        const lockManager: LockManager | null =
            StorageAccessGuard.getLockManager();

        const webLockName = StorageAccessGuard.getWebLockName(scope);
        if (lockManager && webLockName !== null) {
            return StorageAccessGuard.runWithWebLock(
                lockManager,
                webLockName,
                OperationScopeMode.SHARED,
                operation,
                true,
            );
        }

        const key: string = StorageAccessGuard.getScopeKey(scope);
        let finished: Promise<void> | undefined =
            StorageAccessGuard.getExclusiveFinished(key);

        while (finished) {
            await finished;
            finished = StorageAccessGuard.getExclusiveFinished(key);
        }

        return StorageAccessGuard.runInProcess(
            key,
            OperationScopeMode.SHARED,
            () =>
                StorageAccessGuard.runWithScope(
                    scope,
                    OperationScopeMode.SHARED,
                    operation,
                    true,
                ),
        );
    }

    public static runExclusive<T>(
        operation: () => Promise<T>,
        scope: TStorageAccessScope | null = StorageAccessGuard.defaultScope,
    ): Promise<T> {
        const lockManager: LockManager | null =
            StorageAccessGuard.getLockManager();

        const webLockName = StorageAccessGuard.getWebLockName(scope);
        if (lockManager && webLockName !== null) {
            return StorageAccessGuard.runWithWebLock(
                lockManager,
                webLockName,
                OperationScopeMode.EXCLUSIVE,
                operation,
            );
        }

        const key: string = StorageAccessGuard.getScopeKey(scope);
        let acquired: boolean = false;
        const result: Promise<T> = StorageAccessGuard.runInProcess(
            key,
            OperationScopeMode.EXCLUSIVE,
            () => {
                acquired = true;

                return Promise.resolve().then(() =>
                    StorageAccessGuard.runWithScope(
                        scope,
                        OperationScopeMode.EXCLUSIVE,
                        operation,
                    ),
                );
            },
        );

        if (!acquired) {
            return result;
        }

        const finished: Promise<void> = result.then(
            () => undefined,
            () => undefined,
        );

        StorageAccessGuard.exclusiveFinished.set(key, finished);

        void finished.then(() => {
            if (StorageAccessGuard.exclusiveFinished.get(key) === finished) {
                StorageAccessGuard.exclusiveFinished.delete(key);
            }
        });

        return result;
    }
}
