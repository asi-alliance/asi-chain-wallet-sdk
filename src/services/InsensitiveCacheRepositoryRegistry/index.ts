import type { ITableRecord, ITableService } from "@domains/TableService";
import { InsensitiveCacheStorageRepository } from "@domains/InsensitiveCacheStorageRepository";
import { runtimeStorageFabric } from "@fabrics/storage";

export default class InsensitiveCacheRepositoryRegistry {
    private static readonly repositories = new WeakMap<
        ITableService<ITableRecord>,
        InsensitiveCacheStorageRepository
    >();

    public static forStorage(
        storage: ITableService<ITableRecord>,
    ): InsensitiveCacheStorageRepository {
        const repositories = InsensitiveCacheRepositoryRegistry.repositories;
        let repository = repositories.get(storage);

        if (!repository) {
            repository =
                storage === runtimeStorageFabric()
                    ? InsensitiveCacheStorageRepository.getInstance()
                    : new InsensitiveCacheStorageRepository(storage);
            repositories.set(storage, repository);
        }

        return repository;
    }

    public static findForStorage(
        storage: ITableService<ITableRecord>,
    ): InsensitiveCacheStorageRepository | undefined {
        return InsensitiveCacheRepositoryRegistry.repositories.get(storage);
    }
}
