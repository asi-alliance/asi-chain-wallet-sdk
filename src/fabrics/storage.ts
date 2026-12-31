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

const getStorageLocation = (
    isBrowser: boolean,
    options?: IStorageFabricOptions,
): string | undefined =>
    isBrowser ? options?.browserStorageName : options?.nodeStorageDir;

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
): ITableService<ITableRecord> => {
    const isBrowser = typeof window !== "undefined";
    const location = getStorageLocation(isBrowser, options);

    return isBrowser
        ? BrowserStorage.getInstance(location)
        : NodeStorage.getInstance(location);
};

let runtimeStorage: ITableService<ITableRecord> | undefined;

export const persistedStorageFabric = (
    options?: IStorageFabricOptions,
): ITableService<ITableRecord> => {
    const location = getStorageLocation(typeof window !== "undefined", options);

    if (runtimeStorage && location === undefined) {
        return runtimeStorage;
    }

    return storageFabric(options);
};

export const runtimeStorageFabric = (
    options?: IStorageFabricOptions,
): ITableService<ITableRecord> => {
    const isBrowser = typeof window !== "undefined";
    const location = getStorageLocation(isBrowser, options);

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
