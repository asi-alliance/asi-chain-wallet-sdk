import { AccountsStorageRepository } from "@domains/AccountsStorageRepository";
import { CustomNetworksStorageRepository } from "@domains/CustomNetworksStorageRepository";
import { SignersStorageRepository } from "@domains/SignersStorageRepository";
import type { ITableRecord, ITableService } from "@domains/TableService";
import { TransactionReservationsStorageRepository } from "@domains/TransactionReservationsStorageRepository";
import type { IStorageFabricOptions } from "@fabrics/storage";

export enum StorageRepositoryKey {
    ACCOUNTS = "accounts",
    CUSTOM_NETWORKS = "customNetworks",
    SIGNERS = "signers",
    TRANSACTION_RESERVATIONS = "transactionReservations",
}

interface IStorageRepositories {
    [StorageRepositoryKey.ACCOUNTS]: AccountsStorageRepository;
    [StorageRepositoryKey.CUSTOM_NETWORKS]: CustomNetworksStorageRepository;
    [StorageRepositoryKey.SIGNERS]: SignersStorageRepository;
    [StorageRepositoryKey.TRANSACTION_RESERVATIONS]: TransactionReservationsStorageRepository;
}

const REPOSITORY_TYPES: {
    [Key in StorageRepositoryKey]: {
        new (
            options?: IStorageFabricOptions,
            storage?: ITableService<ITableRecord>,
        ): IStorageRepositories[Key];
        getInstance(options?: IStorageFabricOptions): IStorageRepositories[Key];
    };
} = {
    [StorageRepositoryKey.ACCOUNTS]: AccountsStorageRepository,
    [StorageRepositoryKey.CUSTOM_NETWORKS]: CustomNetworksStorageRepository,
    [StorageRepositoryKey.SIGNERS]: SignersStorageRepository,
    [StorageRepositoryKey.TRANSACTION_RESERVATIONS]:
        TransactionReservationsStorageRepository,
};

export default class StorageRepositoryRegistry {
    private static readonly repositories = new WeakMap<
        ITableService<ITableRecord>,
        Partial<IStorageRepositories>
    >();

    public static getRepository<Key extends keyof IStorageRepositories>(
        key: Key,
        storage?: ITableService<ITableRecord>,
        options?: IStorageFabricOptions,
    ): IStorageRepositories[Key] {
        const Repository = REPOSITORY_TYPES[key];

        if (storage === undefined) {
            const repository = Repository.getInstance(options);

            return StorageRepositoryRegistry.forStorage(
                repository.getRawDB(),
                key,
                () => repository,
            );
        }

        return StorageRepositoryRegistry.forStorage(
            storage,
            key,
            () => new Repository(undefined, storage),
        );
    }

    private static forStorage<Key extends keyof IStorageRepositories>(
        storage: ITableService<ITableRecord>,
        key: Key,
        createRepository: () => IStorageRepositories[Key],
    ): IStorageRepositories[Key] {
        let repositories = StorageRepositoryRegistry.repositories.get(storage);

        if (!repositories) {
            repositories = {};
            StorageRepositoryRegistry.repositories.set(storage, repositories);
        }

        const existingRepository: IStorageRepositories[Key] | undefined =
            repositories[key];

        if (existingRepository !== undefined) {
            return existingRepository;
        }

        const repository = createRepository();
        repositories[key] = repository;

        return repository;
    }

    public static findForStorage(
        storage: ITableService<ITableRecord>,
    ): Partial<IStorageRepositories> | undefined {
        return StorageRepositoryRegistry.repositories.get(storage);
    }
}
