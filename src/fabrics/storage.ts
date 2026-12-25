import BrowserStorage from "@domains/BrowserStorage";
import NodeStorage from "@domains/NodeStorage";
import { ITableRecord, ITableService } from "@domains/TableService";
import { StorageOperation, StorageOperationError } from "@domains/CustomError";
import StorageAccessGuard from "@services/StorageAccessGuard";
import type { IStorageAccessScope } from "@services/StorageAccessGuard";

export interface IStorageFabricOptions {
    nodeStorageDir?: string;
}

export const storageAccessFabric = (
    storage: ITableService<ITableRecord>,
): IStorageAccessScope | null => {
    return storage instanceof NodeStorage ? storage : null;
};

const selectStorage = (
    options?: IStorageFabricOptions,
): ITableService<ITableRecord> =>
    typeof window !== "undefined"
        ? BrowserStorage.getInstance()
        : NodeStorage.getInstance(options?.nodeStorageDir);

export const storageFabric = (
    options?: IStorageFabricOptions,
): ITableService<ITableRecord> => {
    const storage = selectStorage(options);

    StorageAccessGuard.setDefaultScope(storageAccessFabric(storage));

    return storage;
};

export const persistedStorageFabric = (
    operation: StorageOperation,
    options?: IStorageFabricOptions,
): ITableService<ITableRecord> => {
    const storage = selectStorage(options);
    const directory = options?.nodeStorageDir;

    if (
        storage instanceof NodeStorage &&
        directory !== undefined &&
        !storage.usesDirectory(directory)
    ) {
        throw new StorageOperationError(
            operation,
            directory,
            "NodeStorage is already bound to another directory",
        );
    }

    return storage;
};
