import ItemManager from "@services/ItemManager";

export enum OperationScopeMode {
    SHARED = "SHARED",
    EXCLUSIVE = "EXCLUSIVE",
}

export interface IOperationScope<TOwner> {
    key: string;
    mode: OperationScopeMode;
    owner: TOwner;
}

interface IOperationScopeHolder<TOwner> {
    owner: TOwner;
    settled: Promise<void>;
    settle: () => void;
}

export default class ConcurrentOperationGuardService<
    TOwner = string,
> extends ItemManager<TOwner> {
    private readonly sharedScopeHolders: Map<
        string,
        Map<symbol, IOperationScopeHolder<TOwner>>
    > = new Map();
    private readonly exclusiveScopeHolders: Map<
        string,
        IOperationScopeHolder<TOwner>
    > = new Map();

    private findConflictOwner(
        reservations: Map<string, TOwner>,
    ): TOwner | null {
        for (const key of reservations.keys()) {
            const owner: TOwner | null = this.get(key);

            if (owner !== null) {
                return owner;
            }
        }

        return null;
    }

    public hasExclusiveScope(key: string): boolean {
        return this.exclusiveScopeHolders.has(key);
    }

    protected hasSharedScopeHolders(key: string): boolean {
        return !!this.sharedScopeHolders.get(key)?.size;
    }

    public hasScopeHolders(key: string): boolean {
        return (
            this.hasExclusiveScope(key) || this.hasSharedScopeHolders(key)
        );
    }

    private findScopeConflictHolder({
        key,
        mode,
    }: IOperationScope<TOwner>): IOperationScopeHolder<TOwner> | null {
        const exclusiveHolder: IOperationScopeHolder<TOwner> | undefined =
            this.exclusiveScopeHolders.get(key);

        if (exclusiveHolder !== undefined) {
            return exclusiveHolder;
        }

        if (mode === OperationScopeMode.SHARED) {
            return null;
        }

        const sharedHolders = this.sharedScopeHolders.get(key);

        return sharedHolders?.values().next().value ?? null;
    }

    private createScopeHolder(owner: TOwner): IOperationScopeHolder<TOwner> {
        let settle!: () => void;
        const settled: Promise<void> = new Promise<void>((resolve) => {
            settle = resolve;
        });

        return { owner, settled, settle };
    }

    private acquireScope(
        { key, mode, owner }: IOperationScope<TOwner>,
        token: symbol,
    ): void {
        const holder: IOperationScopeHolder<TOwner> =
            this.createScopeHolder(owner);

        if (mode === OperationScopeMode.EXCLUSIVE) {
            this.exclusiveScopeHolders.set(key, holder);

            return;
        }

        const sharedHolders: Map<symbol, IOperationScopeHolder<TOwner>> =
            this.sharedScopeHolders.get(key) ?? new Map();

        sharedHolders.set(token, holder);
        this.sharedScopeHolders.set(key, sharedHolders);
    }

    private releaseScope(
        { key, mode }: IOperationScope<TOwner>,
        token: symbol,
    ): void {
        if (mode === OperationScopeMode.EXCLUSIVE) {
            const holder = this.exclusiveScopeHolders.get(key);

            this.exclusiveScopeHolders.delete(key);
            holder?.settle();

            return;
        }

        const sharedHolders = this.sharedScopeHolders.get(key);
        const holder = sharedHolders?.get(token);

        sharedHolders?.delete(token);

        if (sharedHolders?.size === 0) {
            this.sharedScopeHolders.delete(key);
        }

        holder?.settle();
    }

    public async run<T>(
        reservations: Map<string, TOwner>,
        createConflictError: (conflictOwner: TOwner) => Error,
        operation: () => Promise<T>,
        scope?: IOperationScope<TOwner>,
    ): Promise<T> {
        const conflictOwner: TOwner | null =
            (scope ? this.findScopeConflictHolder(scope)?.owner : null) ??
            this.findConflictOwner(reservations);

        if (conflictOwner !== null) {
            throw createConflictError(conflictOwner);
        }

        const scopeToken: symbol = Symbol("operationScope");

        if (scope) {
            this.acquireScope(scope, scopeToken);
        }

        for (const [key, owner] of reservations) {
            this.add(key, owner);
        }

        try {
            return await operation();
        } finally {
            for (const key of reservations.keys()) {
                this.remove(key);
            }

            if (scope) {
                this.releaseScope(scope, scopeToken);
            }
        }
    }

    protected async runWhenScopeAvailable<T>(
        scope: IOperationScope<TOwner>,
        createConflictError: (conflictOwner: TOwner) => Error,
        operation: () => Promise<T>,
    ): Promise<T> {
        let holder: IOperationScopeHolder<TOwner> | null =
            this.findScopeConflictHolder(scope);

        while (holder !== null) {
            await holder.settled;
            holder = this.findScopeConflictHolder(scope);
        }

        return this.run(new Map(), createConflictError, operation, scope);
    }
}
