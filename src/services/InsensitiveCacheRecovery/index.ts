import type Account from "@domains/Account";
import type { IAccountStorageRecord } from "@domains/AccountsStorageRepository";
import type {
    IInsensitiveCacheRecord,
    InsensitiveCacheStorageRepository,
} from "@domains/InsensitiveCacheStorageRepository";
import InsensitiveCacheStorageSerializer from "@services/InsensitiveCacheStorageSerializer";
import StorageManager from "@services/StorageManager";
import KeyFingerprintService from "@services/KeyFingerprint";
import WalletsService from "@services/Wallets";
import { decodeBase16, encodeBase16 } from "@utils/codec";
import { isNonEmptyString } from "@utils/guards/primitives";

export default class InsensitiveCacheRecoveryService {
    private static getVerifiedPublicKey(
        record: IInsensitiveCacheRecord,
        storedAccount: IAccountStorageRecord | undefined,
    ): Uint8Array | null {
        if (
            !storedAccount ||
            storedAccount.hidden ||
            !isNonEmptyString(record.publicKey)
        ) {
            return null;
        }

        const publicKey: Uint8Array = decodeBase16(record.publicKey);

        if (
            encodeBase16(publicKey) !== record.publicKey.toLowerCase() ||
            KeyFingerprintService.fromPublicKey(publicKey) !==
                storedAccount.fingerprint
        ) {
            return null;
        }

        return publicKey;
    }

    private static matchesStoredAccount(
        record: IInsensitiveCacheRecord,
        storedAccount: IAccountStorageRecord | undefined,
    ): boolean {
        const publicKey: Uint8Array | null =
            InsensitiveCacheRecoveryService.getVerifiedPublicKey(
                record,
                storedAccount,
            );

        return (
            publicKey !== null &&
            WalletsService.deriveAddressFromPublicKey(publicKey) ===
                record.address
        );
    }

    private static async ensureRecord(
        repository: InsensitiveCacheStorageRepository,
        expected: IInsensitiveCacheRecord,
        existing: IInsensitiveCacheRecord | undefined,
    ): Promise<void> {
        if (!existing) {
            await repository.saveRecord(expected);

            return;
        }

        if (
            existing.address !== expected.address ||
            existing.publicKey !== expected.publicKey
        ) {
            await repository.updateRecord(expected.id, {
                address: expected.address,
                publicKey: expected.publicKey,
            });
        }
    }

    private static async recoverRecord(
        repository: InsensitiveCacheStorageRepository,
        storedAccount: IAccountStorageRecord | undefined,
        existing: IInsensitiveCacheRecord | undefined,
        account?: Account,
    ): Promise<void> {
        if (
            account &&
            storedAccount &&
            !storedAccount.hidden &&
            storedAccount.fingerprint === account.getFingerprint()
        ) {
            await InsensitiveCacheRecoveryService.ensureRecord(
                repository,
                InsensitiveCacheStorageSerializer.serialize(account),
                existing,
            );

            return;
        }

        if (!existing) {
            return;
        }

        const publicKey: Uint8Array | null =
            InsensitiveCacheRecoveryService.getVerifiedPublicKey(
                existing,
                storedAccount,
            );

        if (!publicKey) {
            await repository.deleteRecord(existing.id);

            return;
        }

        await InsensitiveCacheRecoveryService.ensureRecord(
            repository,
            {
                id: existing.id,
                address: WalletsService.deriveAddressFromPublicKey(publicKey),
                publicKey: existing.publicKey,
            },
            existing,
        );
    }

    public static async recoverAccounts(
        repository: InsensitiveCacheStorageRepository,
        signerId: string,
        accounts: Account[],
        onFailure: () => void,
    ): Promise<void> {
        const storedAccounts: Map<string, IAccountStorageRecord> = new Map(
            (await StorageManager.getAccountsBySignerId(signerId)).map(
                (record: IAccountStorageRecord) => [record.id, record],
            ),
        );

        for (const account of accounts) {
            try {
                const existing: IInsensitiveCacheRecord | null =
                    await repository.getRecord(account.getId());

                await InsensitiveCacheRecoveryService.recoverRecord(
                    repository,
                    storedAccounts.get(account.getId()),
                    existing ?? undefined,
                    account,
                );
            } catch {
                onFailure();
            }
        }
    }

    public static async recoverAll(
        repository: InsensitiveCacheStorageRepository,
        accounts: Account[],
        onFailure: () => void,
    ): Promise<IInsensitiveCacheRecord[]> {
        const storedAccounts: Map<string, IAccountStorageRecord> = new Map(
            (await StorageManager.getAccounts()).map(
                (record: IAccountStorageRecord) => [record.id, record],
            ),
        );
        const existingRecords: Map<string, IInsensitiveCacheRecord> = new Map(
            (await repository.getAllRecords()).map(
                (record: IInsensitiveCacheRecord) => [record.id, record],
            ),
        );
        const availableAccounts: Map<string, Account> = new Map(
            accounts.map((account: Account) => [account.getId(), account]),
        );
        const ids: Set<string> = new Set([
            ...existingRecords.keys(),
            ...availableAccounts.keys(),
        ]);

        for (const id of ids) {
            await InsensitiveCacheRecoveryService.recoverRecord(
                repository,
                storedAccounts.get(id),
                existingRecords.get(id),
                availableAccounts.get(id),
            ).catch(onFailure);
        }

        return (await repository.getAllRecords()).filter(
            (record: IInsensitiveCacheRecord) =>
                InsensitiveCacheRecoveryService.matchesStoredAccount(
                    record,
                    storedAccounts.get(record.id),
                ),
        );
    }
}
