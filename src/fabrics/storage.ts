import BrowserStorage from "@domains/BrowserStorage";
import NodeStorage from "@domains/NodeStorage";
import { ITableRecord, ITableService } from "@domains/TableService";
import { StorageOperation, StorageOperationError } from "@domains/CustomError";
import StorageAccessGuard from "@services/StorageAccessGuard";
import type { TStorageAccessScope } from "@services/StorageAccessGuard";

export interface IStorageFabricOptions {
    nodeStorageDir?: string;
    browserStorageName?: string;
}

export const storageAccessFabric = (
    storage: ITableService<ITableRecord>,
): TStorageAccessScope | null => {
    if (storage instanceof BrowserStorage) {
        return { webLockName: storage.getStorageLockName() };
    }

    return storage instanceof NodeStorage ? storage : null;
};

export const storageFabric = (
    options?: IStorageFabricOptions,
): ITableService<ITableRecord> =>
    typeof window !== "undefined"
        ? BrowserStorage.getInstance(options?.browserStorageName)
        : NodeStorage.getInstance(options?.nodeStorageDir);

export const persistedStorageFabric = storageFabric;

let runtimeStorage: ITableService<ITableRecord> | undefined;

export const runtimeStorageFabric = (
    options?: IStorageFabricOptions,
): ITableService<ITableRecord> => {
    const isBrowser = typeof window !== "undefined";
    const location = isBrowser
        ? options?.browserStorageName
        : options?.nodeStorageDir;

    if (runtimeStorage && location === undefined) {
        return runtimeStorage;
    }

    const storage = storageFabric(options);

    if (runtimeStorage && runtimeStorage !== storage) {
        throw new StorageOperationError(
            StorageOperation.OPEN_DATABASE,
            location ?? "storage",
            isBrowser
                ? "Wallet runtime is already bound to another IndexedDB database"
                : "Wallet runtime is already bound to another directory",
        );
    }

    runtimeStorage = storage;
    StorageAccessGuard.setDefaultScope(storageAccessFabric(storage));

    return storage;
};
