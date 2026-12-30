import type { ITableRecord, ITableService } from "@domains/TableService";
import { StorageMetadataStorageRepository } from "@domains/StorageMetadataStorageRepository";

export default class StorageMetadataRepositoryRegistry {
    private static readonly repositories = new WeakMap<
        ITableService<ITableRecord>,
        StorageMetadataStorageRepository
    >();

    public static forStorage(
        storage: ITableService<ITableRecord>,
    ): StorageMetadataStorageRepository {
        const repositories = StorageMetadataRepositoryRegistry.repositories;
        let repository = repositories.get(storage);

        if (!repository) {
            repository = new StorageMetadataStorageRepository(undefined, storage);
            repositories.set(storage, repository);
        }

        return repository;
    }
}
