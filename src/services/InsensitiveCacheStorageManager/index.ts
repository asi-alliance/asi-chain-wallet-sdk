import type {
    IInsensitiveCacheRecord,
    InsensitiveCacheStorageRepository,
} from "@domains/InsensitiveCacheStorageRepository";
import type { IStorageOperationOptions } from "@domains/TableService";
import { runtimeStorageFabric } from "@fabrics/storage";
import InsensitiveCacheRepositoryRegistry from "@services/InsensitiveCacheRepositoryRegistry";

class InsensitiveCacheStorageManager {
    private static getRepository(
        options?: IStorageOperationOptions,
    ): InsensitiveCacheStorageRepository {
        return InsensitiveCacheRepositoryRegistry.forStorage(
            options?.storage ?? runtimeStorageFabric(),
        );
    }

    public static reportUpdateFailure(): void {
        console.error("Failed to update the insensitive account cache");
    }

    public static init = async (
        options?: IStorageOperationOptions,
    ): Promise<void> => {
        const repository = InsensitiveCacheStorageManager.getRepository(options);
        await repository.initialize();
    };

    public static save = async (
        record: IInsensitiveCacheRecord,
        options?: IStorageOperationOptions,
    ): Promise<void> => {
        const repository = InsensitiveCacheStorageManager.getRepository(options);
        await repository.saveRecord(record);
    };

    public static get = async (
        id: string,
        options?: IStorageOperationOptions,
    ): Promise<IInsensitiveCacheRecord | null> => {
        const repository = InsensitiveCacheStorageManager.getRepository(options);
        return repository.getRecord(id);
    };

    public static getAll = async (
        options?: IStorageOperationOptions,
    ): Promise<IInsensitiveCacheRecord[]> => {
        const repository = InsensitiveCacheStorageManager.getRepository(options);
        return repository.getAllRecords();
    };

    public static update = async (
        id: string,
        updates: Partial<IInsensitiveCacheRecord>,
        options?: IStorageOperationOptions,
    ): Promise<void> => {
        const repository = InsensitiveCacheStorageManager.getRepository(options);
        await repository.updateRecord(id, updates);
    };

    public static delete = async (
        id: string,
        options?: IStorageOperationOptions,
    ): Promise<void> => {
        const repository = InsensitiveCacheStorageManager.getRepository(options);
        await repository.deleteRecord(id);
    };

    public static deleteAll = async (
        ids: string[],
        options?: IStorageOperationOptions,
    ): Promise<void> => {
        for (const id of ids) {
            await InsensitiveCacheStorageManager.delete(id, options);
        }
    };

    public static clear = async (
        options?: IStorageOperationOptions,
    ): Promise<void> => {
        const repository = InsensitiveCacheStorageManager.getRepository(options);
        await repository.clear();
    };

    public static close = (options?: IStorageOperationOptions): void => {
        const storage = options?.storage ?? runtimeStorageFabric();
        InsensitiveCacheRepositoryRegistry.findForStorage(storage)?.close();
    };
}

export default InsensitiveCacheStorageManager;
