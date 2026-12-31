import { ITableRecord, ITableService } from "@domains/TableService";
import { BaseStorageRepository } from "@domains/BaseStorageRepository";
import { runtimeStorageFabric } from "@fabrics/storage";

const INSENSITIVE_CACHE_TABLE_KEY = "INSENSITIVE_CACHE";

export interface IInsensitiveCacheRecord extends ITableRecord {
    address: string;
    publicKey: string;
}

export class InsensitiveCacheStorageRepository extends BaseStorageRepository<IInsensitiveCacheRecord> {
    private static instance: InsensitiveCacheStorageRepository;

    public constructor(storage?: ITableService<ITableRecord>) {
        super(INSENSITIVE_CACHE_TABLE_KEY, undefined, storage);
    }

    public static getInstance(): InsensitiveCacheStorageRepository {
        if (!InsensitiveCacheStorageRepository.instance) {
            InsensitiveCacheStorageRepository.instance =
                new InsensitiveCacheStorageRepository(runtimeStorageFabric());
        }

        return InsensitiveCacheStorageRepository.instance;
    }

    public async saveRecord(record: IInsensitiveCacheRecord): Promise<void> {
        await this.insertRecord(record);
    }

    public async getRecord(
        id: string,
    ): Promise<IInsensitiveCacheRecord | null> {
        return this.getRecordById(id);
    }

    public async getAllRecords(): Promise<IInsensitiveCacheRecord[]> {
        return super.getAllRecords();
    }

    public async updateRecord(
        id: string,
        updates: Partial<IInsensitiveCacheRecord>,
    ): Promise<void> {
        await super.updateRecord(id, updates);
    }

    public async deleteRecord(id: string): Promise<void> {
        await super.deleteRecord(id);
    }

    public async clear(): Promise<void> {
        await this.clearAllData();
    }
}

export { INSENSITIVE_CACHE_TABLE_KEY };
