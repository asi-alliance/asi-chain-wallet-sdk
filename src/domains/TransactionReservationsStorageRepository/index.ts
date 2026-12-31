import { NetworkId } from "@domains/Network";
import { ITableRecord, ITableService } from "@domains/TableService";
import { IStorageFabricOptions, runtimeStorageFabric } from "@fabrics/storage";
import { BaseStorageRepository } from "@domains/BaseStorageRepository";
import { EncryptedData } from "@services/Crypto";

const TRANSACTION_RESERVATIONS_DATA_KEY: string = "TRANSACTION_RESERVATIONS";

export interface ITransactionReservationsStorageRecord extends ITableRecord {
    networkId: NetworkId;
    signerId: string;
    encryptedData: EncryptedData;

    createdAt: number;
    updatedAt?: number;
}

export class TransactionReservationsStorageRepository extends BaseStorageRepository<ITransactionReservationsStorageRecord> {
    private static instance: TransactionReservationsStorageRepository;

    public constructor(
        options?: IStorageFabricOptions,
        storage?: ITableService<ITableRecord>,
    ) {
        super(TRANSACTION_RESERVATIONS_DATA_KEY, options, storage);
    }

    public static getInstance(
        options?: IStorageFabricOptions,
    ): TransactionReservationsStorageRepository {
        const storage = runtimeStorageFabric(options);

        if (!TransactionReservationsStorageRepository.instance) {
            TransactionReservationsStorageRepository.instance =
                new TransactionReservationsStorageRepository(undefined, storage);
        }
        return TransactionReservationsStorageRepository.instance;
    }

    public async saveTransactionReservation(
        id: string,
        networkId: NetworkId,
        signerId: string,
        encryptedData: EncryptedData,
    ): Promise<void> {
        await this.insertRecord({
            id,
            networkId,
            signerId,
            encryptedData,
            createdAt: Date.now(),
        });
    }

    public async getTransactionReservations(
        id: string,
    ): Promise<ITransactionReservationsStorageRecord | null> {
        return this.getRecordById(id);
    }

    public async getAllTransactionReservations(): Promise<
        ITransactionReservationsStorageRecord[]
    > {
        return this.getAllRecords();
    }

    public async getTransactionReservationsBySignerId(
        signerId: string,
    ): Promise<ITransactionReservationsStorageRecord[]> {
        return this.getByFilter(
            (record: ITransactionReservationsStorageRecord) =>
                record.signerId === signerId,
        );
    }

    public async deleteTransactionReservationsBySignerId(
        signerId: string,
    ): Promise<void> {
        const records: ITransactionReservationsStorageRecord[] =
            await this.getTransactionReservationsBySignerId(signerId);

        await this.deleteManyRecords(
            records.map(
                (record: ITransactionReservationsStorageRecord) => record.id,
            ),
        );
    }

    public async updateTransactionReservation(
        id: string,
        updates: Partial<ITransactionReservationsStorageRecord>,
    ): Promise<void> {
        await this.updateRecord(id, updates);
    }

    public async deleteTransactionReservation(id: string): Promise<void> {
        await this.deleteRecord(id);
    }

    public async deleteMultipleTransactionReservations(
        ids: string[],
    ): Promise<void> {
        await this.deleteManyRecords(ids);
    }

    public async hasTransactionReservations(id: string): Promise<boolean> {
        return this.hasRecord(id);
    }

    public async getTransactionReservationsCount(): Promise<number> {
        return this.getRecordsCount();
    }
}

export { TRANSACTION_RESERVATIONS_DATA_KEY };
