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
    private static exclusiveFinished: Promise<void> | null = null;

    private static getLockManager(): LockManager | null {
        return typeof navigator !== "undefined" && navigator.locks
            ? navigator.locks
            : null;
    }

    private static async runWithWebLock<T>(
        lockManager: LockManager,
        mode: OperationScopeMode,
        operation: () => Promise<T>,
        wait: boolean = false,
    ): Promise<T> {
        return await lockManager.request(
            PERSISTED_STORAGE_LOCK_NAME,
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

    public static runShared<T>(operation: () => Promise<T>): Promise<T> {
        const lockManager: LockManager | null =
            StorageAccessGuard.getLockManager();

        if (lockManager) {
            return StorageAccessGuard.runWithWebLock(
                lockManager,
                OperationScopeMode.SHARED,
                operation,
            );
        }

        return StorageAccessGuard.runInProcess(
            OperationScopeMode.SHARED,
            operation,
        );
    }

    public static async runSharedWhenAvailable<T>(
        operation: () => Promise<T>,
    ): Promise<T> {
        const lockManager: LockManager | null =
            StorageAccessGuard.getLockManager();

        if (lockManager) {
            return StorageAccessGuard.runWithWebLock(
                lockManager,
                OperationScopeMode.SHARED,
                operation,
                true,
            );
        }

        while (StorageAccessGuard.exclusiveFinished) {
            await StorageAccessGuard.exclusiveFinished;
        }

        return StorageAccessGuard.runInProcess(
            OperationScopeMode.SHARED,
            operation,
        );
    }

    public static runExclusive<T>(operation: () => Promise<T>): Promise<T> {
        const lockManager: LockManager | null =
            StorageAccessGuard.getLockManager();

        if (lockManager) {
            return StorageAccessGuard.runWithWebLock(
                lockManager,
                OperationScopeMode.EXCLUSIVE,
                operation,
            );
        }

        let acquired: boolean = false;
        const result: Promise<T> = StorageAccessGuard.runInProcess(
            OperationScopeMode.EXCLUSIVE,
            () => {
                acquired = true;

                return Promise.resolve().then(operation);
            },
        );

        if (!acquired) {
            return result;
        }

        const finished: Promise<void> = result.then(
            () => undefined,
            () => undefined,
        );

        StorageAccessGuard.exclusiveFinished = finished;

        void finished.then(() => {
            if (StorageAccessGuard.exclusiveFinished === finished) {
                StorageAccessGuard.exclusiveFinished = null;
            }
        });

        return result;
    }
}
