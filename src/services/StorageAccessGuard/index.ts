import { StorageBusyError } from "@domains/CustomError";
import ConcurrentOperationGuardService, {
    OperationScopeMode,
} from "@services/ConcurrentOperationGuard";
import { PERSISTED_STORAGE_LOCK_NAME } from "@config/index";

const WEB_LOCK_MODES: Record<OperationScopeMode, LockMode> = {
    [OperationScopeMode.SHARED]: "shared",
    [OperationScopeMode.EXCLUSIVE]: "exclusive",
};

export default class StorageAccessGuard {
    private static readonly processGuard: ConcurrentOperationGuardService =
        new ConcurrentOperationGuardService();

    private static getLockManager(): LockManager | null {
        return typeof navigator !== "undefined" && navigator.locks
            ? navigator.locks
            : null;
    }

    private static async runWithWebLock<T>(
        lockManager: LockManager,
        mode: OperationScopeMode,
        operation: () => Promise<T>,
    ): Promise<T> {
        return await lockManager.request(
            PERSISTED_STORAGE_LOCK_NAME,
            { mode: WEB_LOCK_MODES[mode], ifAvailable: true },
            (lock: Lock | null): Promise<T> => {
                if (!lock) {
                    throw new StorageBusyError();
                }

                return operation();
            },
        );
    }

    private static runInProcess<T>(
        mode: OperationScopeMode,
        operation: () => Promise<T>,
    ): Promise<T> {
        return StorageAccessGuard.processGuard.run(
            new Map(),
            () => new StorageBusyError(),
            operation,
            {
                key: PERSISTED_STORAGE_LOCK_NAME,
                mode,
                owner: PERSISTED_STORAGE_LOCK_NAME,
            },
        );
    }

    private static run<T>(
        mode: OperationScopeMode,
        operation: () => Promise<T>,
    ): Promise<T> {
        const lockManager: LockManager | null =
            StorageAccessGuard.getLockManager();

        if (lockManager) {
            return StorageAccessGuard.runWithWebLock(
                lockManager,
                mode,
                operation,
            );
        }

        return StorageAccessGuard.runInProcess(mode, operation);
    }

    public static runShared<T>(operation: () => Promise<T>): Promise<T> {
        return StorageAccessGuard.run(OperationScopeMode.SHARED, operation);
    }

    public static runExclusive<T>(operation: () => Promise<T>): Promise<T> {
        return StorageAccessGuard.run(OperationScopeMode.EXCLUSIVE, operation);
    }
}
