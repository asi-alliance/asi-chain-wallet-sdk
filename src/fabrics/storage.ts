import BrowserStorage from "@domains/BrowserStorage";
import NodeStorage from "@domains/NodeStorage";
import { ITableRecord, ITableService } from "@domains/TableService";
import { StorageOperation, StorageOperationError } from "@domains/CustomError";

export interface IStorageFabricOptions {
    nodeStorageDir?: string;
}

export const storageFabric = (
    options?: IStorageFabricOptions,
): ITableService<ITableRecord> => {
    return typeof window !== "undefined"
        ? BrowserStorage.getInstance()
        : NodeStorage.getInstance(options?.nodeStorageDir);
};

export const persistedStorageFabric = (
    operation: StorageOperation,
    options?: IStorageFabricOptions,
): ITableService<ITableRecord> => {
    const storage = storageFabric(options);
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
