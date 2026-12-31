import type Account from "@domains/Account";
import {
    IInsensitiveCacheRecord,
    InsensitiveCacheStorageRepository,
} from "@domains/InsensitiveCacheStorageRepository";
import InsensitiveCacheRecoveryService from "@services/InsensitiveCacheRecovery";
import KeyedReadWriteLock from "@services/KeyedReadWriteLock";
import ReadWriteLock from "@services/ReadWriteLock";

class InsensitiveCacheStorageManager {
    private static readonly storageLock: ReadWriteLock = new ReadWriteLock();
    private static readonly walletLocks: KeyedReadWriteLock =
        new KeyedReadWriteLock();

    public static reportUpdateFailure(): void {
        console.error("Failed to update the insensitive account cache");
    }

    public static init = (): Promise<void> =>
        InsensitiveCacheStorageManager.storageLock.runExclusive(() =>
            InsensitiveCacheStorageRepository.getInstance().initialize(),
        );

    public static save = (
        record: IInsensitiveCacheRecord,
    ): Promise<void> =>
        InsensitiveCacheStorageManager.storageLock.runExclusive(() =>
            InsensitiveCacheStorageRepository.getInstance().saveRecord(record),
        );

    public static get = (
        id: string,
    ): Promise<IInsensitiveCacheRecord | null> =>
        InsensitiveCacheStorageManager.storageLock.runShared(() =>
            InsensitiveCacheStorageRepository.getInstance().getRecord(id),
        );

    public static getAll = (): Promise<IInsensitiveCacheRecord[]> =>
        InsensitiveCacheStorageManager.storageLock.runShared(() =>
            InsensitiveCacheStorageRepository.getInstance().getAllRecords(),
        );

    public static update = (
        id: string,
        updates: Partial<IInsensitiveCacheRecord>,
    ): Promise<void> =>
        InsensitiveCacheStorageManager.storageLock.runExclusive(() =>
            InsensitiveCacheStorageRepository.getInstance().updateRecord(
                id,
                updates,
            ),
        );

    public static delete = (id: string): Promise<void> =>
        InsensitiveCacheStorageManager.storageLock.runExclusive(() =>
            InsensitiveCacheStorageRepository.getInstance().deleteRecord(id),
        );

    public static deleteAll = (ids: string[]): Promise<void> =>
        InsensitiveCacheStorageManager.storageLock.runExclusive(async () => {
            const repository: InsensitiveCacheStorageRepository =
                InsensitiveCacheStorageRepository.getInstance();

            for (const id of ids) {
                await repository.deleteRecord(id);
            }
        });

    public static recoverAccounts(
        signerId: string,
        accounts: Account[],
    ): Promise<void> {
        return InsensitiveCacheStorageManager.storageLock
            .runShared(() =>
                InsensitiveCacheStorageManager.walletLocks.runExclusive(
                    signerId,
                    () =>
                        InsensitiveCacheRecoveryService.recoverAccounts(
                            InsensitiveCacheStorageRepository.getInstance(),
                            signerId,
                            accounts,
                            InsensitiveCacheStorageManager.reportUpdateFailure,
                        ),
                ),
            )
            .catch(InsensitiveCacheStorageManager.reportUpdateFailure);
    }

    public static recoverAndGetAll(
        accounts: Account[],
    ): Promise<IInsensitiveCacheRecord[]> {
        return InsensitiveCacheStorageManager.storageLock.runExclusive(() =>
            InsensitiveCacheRecoveryService.recoverAll(
                InsensitiveCacheStorageRepository.getInstance(),
                accounts,
                InsensitiveCacheStorageManager.reportUpdateFailure,
            ),
        );
    }

    public static async recoverAll(): Promise<void> {
        await InsensitiveCacheStorageManager.recoverAndGetAll([]).catch(
            InsensitiveCacheStorageManager.reportUpdateFailure,
        );
    }

    public static clear = (): Promise<void> =>
        InsensitiveCacheStorageManager.storageLock.runExclusive(() =>
            InsensitiveCacheStorageRepository.getInstance().clear(),
        );

    public static close = (): void => {
        InsensitiveCacheStorageRepository.getInstance().close();
    };
}

export default InsensitiveCacheStorageManager;
