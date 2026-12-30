import type {
    IWebLockStorageAccessScope,
    TStorageAccessScope,
} from "@services/StorageAccessGuard";

export const isWebLockScope = (
    scope: TStorageAccessScope | null,
): scope is IWebLockStorageAccessScope =>
    scope !== null && "webLockName" in scope;
