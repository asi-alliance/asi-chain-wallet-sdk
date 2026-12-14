import ReadWriteLock from "@services/ReadWriteLock";

interface ILockEntry {
    lock: ReadWriteLock;
    operationCount: number;
}

export default class KeyedReadWriteLock {
    private readonly locks: Map<string, ILockEntry> = new Map();

    private async run<T>(
        key: string,
        schedule: (lock: ReadWriteLock) => Promise<T>,
    ): Promise<T> {
        const entry = this.locks.get(key) ?? {
            lock: new ReadWriteLock(),
            operationCount: 0,
        };

        this.locks.set(key, entry);
        entry.operationCount++;

        try {
            return await schedule(entry.lock);
        } finally {
            entry.operationCount--;

            if (entry.operationCount === 0) {
                this.locks.delete(key);
            }
        }
    }

    public runShared<T>(key: string, operation: () => Promise<T>): Promise<T> {
        return this.run(key, (lock) => lock.runShared(operation));
    }

    public runExclusive<T>(
        key: string,
        operation: () => Promise<T>,
    ): Promise<T> {
        return this.run(key, (lock) => lock.runExclusive(operation));
    }
}
