import { join } from "path";
import type { AsyncLocalStorage } from "async_hooks";
import type * as FileSystem from "fs/promises";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";
import { StorageBusyError } from "@domains/CustomError";
import { OperationScopeMode } from "@services/ConcurrentOperationGuard";
import KeyedReadWriteLock from "@services/KeyedReadWriteLock";

const LOCK_DIRECTORY_NAME: string = ".asi-wallet-locks";
const DIRECTORY_LOCK_NAME: string = "directory.lock";
const LOCK_RETRY_MS: number = 10;

interface ILockScope {
    mode: OperationScopeMode;
    active: boolean;
    operations: Set<Promise<void>>;
    keyedLock: KeyedReadWriteLock;
}

interface IFileLocks {
    tryLock(fd: number, options: { shared: boolean }): boolean;
    unlock(fd: number): void;
}

interface ILockRuntime {
    fs: typeof FileSystem;
    fileLocks: IFileLocks;
    context: AsyncLocalStorage<Map<string, ILockScope>>;
}

export default class DirectoryReadWriteLock {
    private static runtime: ILockRuntime | null = null;

    private readonly lockDirectory: string;
    private readonly keyedLock: KeyedReadWriteLock = new KeyedReadWriteLock();

    constructor(directory: string) {
        this.lockDirectory = join(directory, LOCK_DIRECTORY_NAME);
    }

    private static loadRuntime(): ILockRuntime {
        const fs = globalThis.process.getBuiltinModule("fs/promises");
        const { createRequire } = globalThis.process.getBuiltinModule("module");
        const { AsyncLocalStorage } =
            globalThis.process.getBuiltinModule("async_hooks");

        const context = new AsyncLocalStorage<Map<string, ILockScope>>();
        const fileLocks: IFileLocks =
            createRequire(import.meta.url)("fs-native-extensions");

        return {
            fs,
            fileLocks,
            context,
        };
    }

    private static getRuntime(): ILockRuntime {
        DirectoryReadWriteLock.runtime ??= DirectoryReadWriteLock.loadRuntime();

        return DirectoryReadWriteLock.runtime;
    }

    private static async runWithFileLock<T>(
        { fs, fileLocks }: ILockRuntime,
        path: string,
        mode: OperationScopeMode,
        operation: () => Promise<T>,
        wait: boolean,
    ): Promise<T> {
        const file = await fs.open(path, "a+");

        try {
            while (
                !fileLocks.tryLock(file.fd, {
                    shared: mode === OperationScopeMode.SHARED,
                })
            ) {
                if (!wait) {
                    throw new StorageBusyError();
                }

                await new Promise<void>((resolve) =>
                    setTimeout(resolve, LOCK_RETRY_MS),
                );
            }

            try {
                return await operation();
            } finally {
                fileLocks.unlock(file.fd);
            }
        } finally {
            await file.close();
        }
    }

    private static runInScope<T>(
        scope: ILockScope,
        operation: () => Promise<T>,
    ): Promise<T> {
        const result: Promise<T> = Promise.resolve().then(operation);
        const settled: Promise<void> = result.then(
            () => undefined,
            () => undefined,
        );

        scope.operations.add(settled);

        void settled.then(() => scope.operations.delete(settled));

        return result;
    }

    private static async createScope<T>(
        runtime: ILockRuntime,
        directory: string,
        mode: OperationScopeMode,
        operation: () => Promise<T>,
    ): Promise<T> {
        const scopes = new Map(runtime.context.getStore());
        const scope: ILockScope = {
            mode,
            active: true,
            operations: new Set(),
            keyedLock: new KeyedReadWriteLock(),
        };

        scopes.set(directory, scope);

        try {
            return await runtime.context.run(scopes, operation);
        } finally {
            while (scope.operations.size) {
                await Promise.all(scope.operations);
            }

            scope.active = false;
        }
    }

    private async run<T>(
        mode: OperationScopeMode,
        operation: (runtime: ILockRuntime, directory: string) => Promise<T>,
        wait: boolean,
    ): Promise<T> {
        const runtime: ILockRuntime = DirectoryReadWriteLock.getRuntime();

        await runtime.fs.mkdir(this.lockDirectory, { recursive: true });

        const directory: string = await runtime.fs.realpath(this.lockDirectory);
        const scope: ILockScope | undefined =
            runtime.context.getStore()?.get(directory);
        const runOperation = (): Promise<T> => operation(runtime, directory);

        if (scope?.active) {
            if (
                mode === OperationScopeMode.EXCLUSIVE &&
                scope.mode === OperationScopeMode.SHARED
            ) {
                throw new StorageBusyError();
            }

            return DirectoryReadWriteLock.runInScope(scope, runOperation);
        }

        return DirectoryReadWriteLock.runWithFileLock(
            runtime,
            join(directory, DIRECTORY_LOCK_NAME),
            mode,
            () =>
                DirectoryReadWriteLock.createScope(
                    runtime,
                    directory,
                    mode,
                    runOperation,
                ),
            wait,
        );
    }

    private getKeyedLock(): KeyedReadWriteLock {
        const scopes = DirectoryReadWriteLock.runtime?.context.getStore();
        const exclusiveScope = Array.from(scopes?.values() ?? []).find(
            (scope) =>
                scope.active && scope.mode === OperationScopeMode.EXCLUSIVE,
        );

        return exclusiveScope?.keyedLock ?? this.keyedLock;
    }

    private runKeyed<T>(
        key: string,
        mode: OperationScopeMode,
        operation: () => Promise<T>,
    ): Promise<T> {
        const keyedLock: KeyedReadWriteLock = this.getKeyedLock();
        const lockName: string = `${bytesToHex(sha256(utf8ToBytes(key)))}.lock`;
        const scopeKey: string = join(this.lockDirectory, lockName);
        const runOperation = (): Promise<T> =>
            this.run(
                OperationScopeMode.SHARED,
                (runtime, directory) =>
                    DirectoryReadWriteLock.runWithFileLock(
                        runtime,
                        join(directory, lockName),
                        mode,
                        operation,
                        true,
                    ),
                true,
            );

        return mode === OperationScopeMode.SHARED
            ? keyedLock.runShared(scopeKey, runOperation)
            : keyedLock.runExclusive(scopeKey, runOperation);
    }

    public runShared<T>(operation: () => Promise<T>, wait: boolean): Promise<T> {
        return this.run(OperationScopeMode.SHARED, operation, wait);
    }

    public runExclusive<T>(
        operation: () => Promise<T>,
        wait: boolean,
    ): Promise<T> {
        return this.run(OperationScopeMode.EXCLUSIVE, operation, wait);
    }

    public runKeyedShared<T>(
        key: string,
        operation: () => Promise<T>,
    ): Promise<T> {
        return this.runKeyed(key, OperationScopeMode.SHARED, operation);
    }

    public runKeyedExclusive<T>(
        key: string,
        operation: () => Promise<T>,
    ): Promise<T> {
        return this.runKeyed(key, OperationScopeMode.EXCLUSIVE, operation);
    }
}
