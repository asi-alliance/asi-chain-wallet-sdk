import BrowserStorage, {
    DEFAULT_BROWSER_STORAGE_NAME,
} from "@domains/BrowserStorage";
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

export const persistedStorageFabric = (
    options?: IStorageFabricOptions,
): ITableService<ITableRecord> =>
    typeof window !== "undefined"
        ? BrowserStorage.getInstance(options?.browserStorageName)
        : NodeStorage.getInstance(options?.nodeStorageDir);

export const runtimeStorageFabric = (
    options?: IStorageFabricOptions,
): ITableService<ITableRecord> => {
    const name = options?.browserStorageName;

    if (
        typeof window !== "undefined" &&
        name !== undefined &&
        name !== DEFAULT_BROWSER_STORAGE_NAME
    ) {
        throw new StorageOperationError(
            StorageOperation.OPEN_DATABASE,
            name,
            "client storage currently requires the default IndexedDB database",
        );
    }

    return persistedStorageFabric(options);
};

export const storageFabric = (
    options?: IStorageFabricOptions,
): ITableService<ITableRecord> => {
    const storage = runtimeStorageFabric(options);

    StorageAccessGuard.setDefaultScope(storageAccessFabric(storage));

    return storage;
};
