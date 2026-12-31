# Services Reference

This file documents the current service modules under `src/services`.

Services split into a few groups:

- **Managers** — in-memory ownership of domain objects (`ItemManager`,
  `WalletManager`, `AccountManager`, `AccountsService`,
  `ReservationAdapterManager`, `TransactionReservationsManager`,
  `DisposableItemManager`).
- **Events & lifecycle** — `ClientEventBus`, `ClientLifecycleGuard`,
  `LifecycleOperationGuardService`, `KeyedLifecycleGuardService`,
  `SerialOperationQueue`, `ConcurrentOperationGuardService`,
  `WalletOperationGuardService`, `ReservationOperationGuardService`.
- **Read models** — `TransactionsHistoryAggregator`, `CollectionQueryService`.
- **Persistence orchestration** — `StorageBootstrap`, `StorageMigrationRunner`,
  `StorageManager`, `NetworkManager`, `InsensitiveCacheStorageManager`,
  `InsensitiveCacheStorageSerializer`, `WalletPersistenceService`,
  `WalletUniquenessService`, `LegacyFingerprintService` (transitional).
- **API services** — instantiated by `ApiServiceRegistry`: `DeployService`,
  `BlockService`, `AccountDataService`, `AssetsService`, `TransactionService`,
  `DeployStatusPoller`, plus the `GraphqlParser`, `HttpResponseParser`, and
  `JsonTextScanner` helpers.
- **Keyfiles** — `ExportKeyfileService`, `ImportKeyfileService`,
  `KeyfileSerializer`, `WalletImportService`.
- **Crypto / key primitives** — `CryptoService`, `WalletsService`,
  `MnemonicService`, `KeyDerivationService`, `KeysManager`, `SignerService`,
  `KeyFingerprintService`, `BinaryWriter` (documented under domains).

---

## Managers

### ItemManager (`src/services/ItemManager/index.ts`)

Generic in-memory `Map<string, T>` registry used as a base class.

```ts
add(id: string, item: T): void
addMany(entries: Iterable<[string, T]>): void
remove(id: string): T          // throws when missing
get(id: string): T | null
has(id: string): boolean
hasByFilter(filter: (item: T) => boolean): boolean
getByFilter(filter: (item: T) => boolean): T[]
removeByFilter(filter: (item: T) => boolean): T[]
getAll(): T[]
getMap(): Map<string, T>
clear(): void
```

### DisposableItemManager (`src/services/DisposableItemManager/index.ts`)

`ItemManager` whose items implement `IDisposable`. Calls `dispose()` on overwrite,
removal, and clear.

```ts
interface IDisposable {
    dispose(): void;
}
```

### WalletManager (`src/services/WalletManager/index.ts`)

`ItemManager<Wallet>` that bridges wallets to `StorageManager`. Owned by `Client`.

```ts
createHD(params: ICreateHDWalletParams, secretProvider): Promise<Wallet> // { accountName, index? }
createPrivateKey(accountName: string, secretProvider): Promise<Wallet>
importKeyfile(payload: IImportKeyfileWalletPayload, passwordProvider): Promise<Wallet>
open(signerId: string, passwordProvider): Promise<Wallet>
delete(id: string): Promise<Wallet>              // drops it from memory, then deletePersisted
deletePersisted(wallet: Wallet): Promise<void>   // removes accounts, reservations, and signer from storage
getBySignerId(signerId: string): Wallet | null
deriveAccount(walletId, accountName, passwordProvider): Promise<IDerivedAccount>
hideAccount(walletId, accountId): Promise<Account>
unhideAccount(walletId, accountId): Promise<Account>
removeAccount(walletId, accountId): Promise<Account> // @deprecated, use hideAccount
renameAccount(walletId, accountId, name): Promise<void>
getAccount(walletId, accountId): Account          // delegates to Wallet.getAccount
getPublicWalletsMetadata(): Promise<IWalletMetadata[]>
count(): Promise<number>
countInStorage(): Promise<number>
```

`ICreateHDWalletParams` no longer carries the mnemonic: the recovery phrase
arrives through the `SecretsProvider` instead (see
[SecretsProvider](DOMAINS.md#secretsprovider-srcdomainssecretsproviderindexts)).

`getBySignerId` exists because wallets are keyed by `walletId` in memory while
keyfiles and stored records identify a wallet by its `signerId`. Keyfile account
import uses it to find the open wallet a set of accounts belongs to.

`IWalletMetadata = { signerId, type, accounts, hiddenAccounts? }` is the
lightweight, non-secret listing used by UIs to render closed wallets. `accounts`
contains visible entries. The SDK supplies `hiddenAccounts` separately, and
the property stays optional for callers that construct metadata themselves.
Both lists are sorted by derivation index through
`KeyDerivationService.compareIndexes`, the same rule `AccountManager` applies, so
a closed wallet lists its accounts in the order they will appear once it is
opened rather than in storage insertion order.

`open` replaces the former `unlock`: loading a stored wallet into memory and
holding a signing session are separate steps now, and only the first belongs
here (see [Open vs unlocked](DOMAINS.md#open-vs-unlocked)). After restoring the
wallet, `open` calls `LegacyFingerprintService.upgradeSignerFingerprint`, which
rewrites a legacy HD fingerprint in storage with the one the restored signer
carries. A failed open (a wrong password, a corrupted record) writes nothing.

`deletePersisted` is the storage half of a removal, split out so that
`Client.removeWallet` can detach the wallet from memory first, wait for the
operations still running on it, and only then delete it. It also deletes the
signer's persisted reservations, so a wallet removed while it still held funds
does not leave orphaned reservation records behind.

Concurrency and duplicates are enforced here, not in `Client`, through the
`WalletOperationGuardService` **singleton**, shared by every `WalletManager`
instance and by `WalletPersistenceService`. Sharing it is deliberate: two
managers over the same storage must not each think they are the only writer.

- `open` and `deriveAccount` run inside `runWalletAction`, so a second concurrent
  attempt at the same action on the same signer throws
  `WalletActionInProgressError` instead of racing.
- `persist` (the tail of every create and import path) runs inside
  `runWalletCreation`, which reserves the wallet's fingerprints for the duration
  and then delegates the storage check to
  [WalletUniquenessService](#walletuniquenessservice-srcserviceswalletuniquenessindexts).
  Before that check it asks
  [LegacyFingerprintService](#legacyfingerprintservice-srcserviceslegacyfingerprintindexts)
  whether an HD wallet duplicates a signer that still carries a legacy
  fingerprint, which is why `persist` receives the secret provider.

The reservation is what closes the window a storage-only check would leave open:
two identical wallets created in the same tick would both read an empty storage,
so the second one is rejected on the in-memory reservation instead.

### AccountManager (`src/services/AccountManager/index.ts`)

`ItemManager<Account>` owned by each `Wallet`. It holds the accounts and their
order, nothing else — the active-account state it used to carry is gone.

```ts
create(payload: TCreateAccountPayload, secretProvider): Promise<ICreatedAccountData>
addAccounts(accounts: Account[]): void
remove(id: string): Account
update(id: string, payload: TEditableAccountOptions): void
getAccounts(): Account[]
getAccountsMap(): Map<string, Account>
getAccount(id: string): Account | null
```

`ICreatedAccountData = { accountId: string; account: Account }`.

Accounts are kept **ordered by derivation index**, not by insertion order. The
manager sorts on construction and re-sorts after `create` and `addAccounts`, so
a wallet restored from storage, a wallet whose accounts arrived from a keyfile,
and a wallet that has just derived a new account all enumerate their accounts in
the same order. Ordering uses `KeyDerivationService.compareIndexes`, which sorts
indexed accounts ascending and pushes index-less ones (an imported private key
has no derivation index) to the end.

That ordering is what a UI listing accounts gets: the first entry is the lowest
derivation index, not whichever account happened to be inserted first, so an
imported wallet lists `m/44'/.../0` first instead of `m/44'/.../3`.

`addAccounts` registers several already-created accounts at once and re-sorts the
map afterwards. `remove` is a plain removal. Neither touches any selection: an
account is chosen per call by the caller, so a bulk keyfile import or a deletion
elsewhere in the list cannot move the selection out from under the user (see
[No active account](DOMAINS.md#no-active-account)).

### AccountsService (`src/services/Accounts/index.ts`)

Creates a batch of accounts from one secret provider, sequentially.

```ts
AccountsService.createAccounts(accounts: TCreateAccountPayload[], secretProvider): Promise<Account[]>
```

Deliberately sequential rather than `Promise.all`: each `Account.create` derives
a key from the shared secret, and serializing keeps only one derivation in flight
at a time. It creates accounts in memory only — persistence is
`WalletPersistenceService`'s job, which is what lets the keyfile import preview
derive addresses without writing anything.

### ReservationAdapterManager (`src/services/ReservationAdapterManager/index.ts`)

`DisposableItemManager<ReservationAdapter>` keyed by wallet id. Owned by `Client`.

```ts
new ReservationAdapterManager({ reservationAdapters?, onReservationsChanged? })

create(wallet, passwordProvider?): Promise<ReservationAdapter>
remove(id: string): ReservationAdapter
removeByFilter(filter: (adapter: ReservationAdapter) => boolean): ReservationAdapter[]
clear(): void
getReservationsByWallet(): TReservationsByWallet
getAllReservations(): ITransactionReservation[]
getIncomingReservations(targetAddress: Address): ITransactionReservation[]
getPendingTransactions(walletId: string, account: Account): Transaction[]
hasNetworkReservations(networkId: NetworkId): boolean
isExclusiveNetwork(networkId: NetworkId): boolean
runExclusiveNetworkAction<T>(networkId: NetworkId, operation: () => Promise<T>): Promise<T>
removeNetworkReservations(networkId: NetworkId): Promise<void> // @EnsureExclusiveNetwork
```

Reservations are encrypted with the signer's data key, so building the adapter
needs an active session or the optional `passwordProvider` — `Client` forwards
the provider it already has when creating or opening a wallet.

This manager owns the reservation change notification. `Client` passes a single
`onReservationsChanged` callback at construction, and every path that can alter
the picture re-fires it: `create`, `remove`, `removeByFilter`, `clear`,
`removeNetworkReservations` (in a `finally`, so a partial failure still notifies),
plus the `onAdded` / `onReplaced` / `onRemoved` / `onConfirmed` / `onExpired`
/ `onReleased` / `onReleaseFailed` callbacks it subscribes on each adapter (a
verdict release notifies like a confirmation, and so does a release whose
storage delete failed, because the reservation already left memory). `Client` turns that one callback into
the `reservationsChanged` event with `getReservationsByWallet()` as the payload,
so no caller has to wire adapter callbacks itself. `onReplaced` and `onRemoved`
are new: an externally managed reservation can be rewritten or dropped without
ever being confirmed, and a UI showing available balance has to hear about it.

`hasNetworkReservations` answers whether any open wallet still holds funds on a
network, which is what `Client.hasNetworkReservations` exposes to UIs before a
network is removed. `removeNetworkReservations` fans a removed or reconfigured
network out to every adapter.

**Cross-wallet reads.** A reservation is stored by the wallet that created it,
but its recipient may be an account of a different local wallet. This manager is
the only place that can see every adapter at once, so the cross-wallet reads live
here: `getAllReservations` flattens all adapters, and `getIncomingReservations`
filters them down to transfers addressed to one account, excluding self-transfers
so the sender does not see its own row twice. `getPendingTransactions(walletId,
account)` is what `Client.getTransactionsHistory` calls: it concatenates the
incoming rows drawn from every wallet with the outgoing rows of this wallet's own
adapter, each rendered from the reading account's point of view.

**Network exclusivity.** `runExclusiveNetworkAction` takes an exclusive scope on
a network through the shared
[ReservationOperationGuardService](#reservationoperationguardservice-srcservicesreservationoperationguardindexts)
and runs the operation inside it. `Client.updateNetwork` and `Client.removeNetwork`
wrap their whole body in it, so the config change and the reservation cleanup are
one atomic step with respect to reservation writes. `removeNetworkReservations`
is decorated with `@EnsureExclusiveNetwork` and refuses to run outside that
scope, which makes the requirement structural instead of a convention a future
call site could forget. `isExclusiveNetwork` is the predicate the decorator
reads.

### TransactionReservationsManager (`src/services/TransactionReservationsManager/index.ts`)

In-memory tracker for active reservations. Each reservation is watched by a
`DeployStatusPoller` bound to that reservation's own network (through
`ApiClientManager.createNetworkContext`) and also gets an expiration timer;
confirmation, a deploy verdict (`Rejected`, `Expired`, `Failed`) or expiry
removes it and fires the matching callback. Any other poller failure (a polling
error or the watch timeout) only stops the watcher and fires `onFailed` — the
reservation and its expiration timer stay, so the deploy status being unknown
keeps the funds locked until the reservation genuinely expires. On the `rust`
profile the watch timeout is the reservation's remaining lifetime instead of
the fixed `DEPLOY_STATUS_POLLING_TIMEOUT`, because a queued deploy can outlive
the fixed timeout and still land. The expiration timer is set through
`setLongTimeout`, so an expiry further away than `MAX_TIMER_DELAY_MS` (about
24.8 days) does not fire early. Implements `IClosable` (see
[ClosableDomain](DOMAINS.md#closabledomain-srcdomainsclosabledomainindexts)).

It extends `ItemManager<ITransactionReservation>`, so the map, the filtered
reads, and `clear` come from there instead of being reimplemented over a private
`Map`.

```ts
new TransactionReservationsManager(reservations, options?: ITransactionReservationsManagerOptions)
add(id: string, reservation): void
replace(reservation): void      // @EnsureExclusiveReservation
remove(id: string): ITransactionReservation
get(id: string): ITransactionReservation | null
getKnown(id: string): ITransactionReservation   // throws when unknown
getAll(): ITransactionReservation[]
getByNetworkId(networkId: NetworkId): ITransactionReservation[]
getByAccountId(accountId: string, networkId: NetworkId): ITransactionReservation[]
removeByNetworkId(networkId: NetworkId): ITransactionReservation[]
ensureUniqueDeployId(deployId: string, networkId: NetworkId, excludedReservationId?: string): void
isExclusiveReservation(id: string): boolean
runExclusive<T>(id: string, operation: () => Promise<T>): Promise<T>
subscribe(reservationId: string, callbacks: IDeployWatchCallbacks): () => void
isActive(): boolean
close(): void                   // stops every watcher and timer, drops subscribers and reservations
```

One manager holds the reservations of every network, so reads are keyed by
network id. `subscribe` attaches per-reservation deploy-watch callbacks on top of
the shared `watchCallbacks` and returns its own unsubscribe; it is what
`ReservationAdapter` hands back inside `IReservedOperationResult`.

`close` replaces the former `dispose` and is terminal. After it, `add` is a
silent no-op (`@SkipWhenInactive`), so a submission that completes after its
wallet was closed cannot re-arm a watcher, and `subscribe` immediately calls the
subscriber's `onError` with `DomainClosedError` and returns a no-op unsubscribe
(`@FailSubscriptionWhenInactive`), so a late subscriber learns that no events
will come instead of waiting forever. `ReservationAdapter.dispose` closes its
manager.

`get` returns `null` for an unknown id, `getKnown` throws. The distinction
matters because most call sites here are acting on a reservation the caller has
just named, where a silent `null` would turn into a confusing failure further
down.

`ensureUniqueDeployId` enforces one reservation per deploy per network.
`excludedReservationId` lets an update keep its own deploy id without colliding
with itself.

**`runExclusive` and the rearm cycle.** An in-flight reservation owns two timers:
a `DeployStatusPoller` watching for confirmation and an expiration timeout. Both
can fire at any moment and both delete the reservation. Rewriting or removing a
reservation while they are armed is a race: a confirmation landing halfway
through an update would delete the record the update is about to persist.
`runExclusive` closes it — it marks the reservation exclusive, cancels its
watcher, clears its expiration timer, runs the operation, and then rearms both in
a `finally` (only if the reservation still exists, so a removal does not resurrect
its own timers). `replace` is decorated with `@EnsureExclusiveReservation` and
throws unless it is called inside that window, so the ordering cannot be
bypassed.

```ts
interface ITransactionReservationsManagerOptions {
    onAdded?(reservation): void;
    onReplaced?(reservation): void;
    onRemoved?(reservation): void;
    onConfirmed?(reservation): void;
    onExpired?(reservation): void;
    onFailed?(reservation, error: Error): void;
    onReleased?(reservation, verdict: DeployVerdictError): void;
    watchCallbacks?: IDeployWatchCallbacks;
    watchOptions?: IDeployWatchOptions;
}
```

`onAdded` fires from `add` only, so reservations restored through the
constructor stay silent — the caller already knows about them. `onReplaced` and
`onRemoved` cover the externally driven edits. `removeByNetworkId` deliberately
does not fire `onRemoved` per reservation: it is the bulk path behind a network
wipe, which notifies once at the manager level instead of once per record.

`onFailed` is a notification, not a release signal: the reservation survives it
and is dropped only by `onConfirmed`, `onExpired` or `onReleased`, which are the
callbacks `ReservationAdapter` uses to delete the stored record.

On a verdict the manager notifies the watch subscribers' `onVerdict`, releases
the reservation, and waits for the release callback to settle before notifying
watch subscribers' `onError` with the same `DeployVerdictError`. Subscribers
that join during release can receive the verdict immediately and receive
`onError` when release finishes. Option callbacks and subscribers run in isolation
(`runProtected`, failures go to `console.error`), so a throwing or rejecting
callback neither blocks the other subscribers nor the release.

---

## Events & lifecycle

### ClientEventBus (`src/services/ClientEventBus/index.ts`)

Typed pub/sub behind `Client.getEventBus()`. Owned by `Client`, which is the only
code allowed to `emit`.

```ts
new ClientEventBus(onListenerError?: TClientEventListenerErrorHandler)

getSource(): IClientEventSource // frozen { on, off } handed to integrators
on<TName>(name: TName, listener: TClientEventListener<TName>): TUnsubscribe
off<TName>(name: TName, listener: TClientEventListener<TName>): void
emit<TName>(name: TName, ...payload: IClientEventMap[TName]): void
clear(): void
```

`IClientEventMap` ties each `ClientEvent` member to its payload tuple, so
`on(ClientEvent.ACCOUNTS_CHANGED, listener)` type-checks the listener's
`(walletId, accounts)` signature. The event names and payloads are listed in
[Client events](DOMAINS.md#events).

Two properties matter for integrators:

- **Late subscription.** Listeners can be attached and detached at any point in
  the client's life, unlike the constructor-time `IClientEventDispatcher`. `on`
  returns its own unsubscribe.
- **Listener isolation.** `emit` iterates over a snapshot of the bucket, so a
  listener that unsubscribes during dispatch cannot corrupt the loop, and each
  listener is invoked through `runProtected`. A synchronous throw or a rejected
  promise is routed to `onListenerError(name, error)`; an error handler that
  throws in turn is only logged. A broken listener can therefore never break the
  SDK operation that emitted the event, and the bus does not await async
  listeners.

`getSource` returns a frozen facade so that handing the bus to UI code does not
hand over `emit` and `clear` with it.

### ClientLifecycleGuard (`src/services/ClientLifecycleGuard/index.ts`)

`LifecycleGuard` specialized for wallet-scoped work.

```ts
new ClientLifecycleGuard(discardWallet: (wallet: Wallet) => void)

runWalletPublication(operation: () => Promise<Wallet>, setupWallet?: (wallet: Wallet) => Promise<unknown>): Promise<Wallet>
runAccountsUpdate<T>(signerId: string, operation: () => Promise<T>): Promise<T>
```

`Client` wraps `createHDWallet`, `createPrivateKeyWallet`, `openWallet`, and
`importWalletKeyfile` in `runWalletPublication`. If the guard was invalidated
while the wallet was being built (a logout, a `clearPersistence`, or a `close`),
the finished wallet is handed to `discardWallet` — which locks it and drops it
from both the wallet manager and the reservation adapter manager — and the caller
gets a `WalletOperationCancelledError`.

`setupWallet` is the second phase of a publication: holding the signing session
and creating the reservation adapter for the wallet that `operation` produced. If
it throws, the same `discardWallet` runs and the original error is rethrown, so a
failed setup never leaves a half-published wallet in the client. The rollback
covers memory only; what `operation` already persisted stays in storage.

`runAccountsUpdate` is the same generation check for work that produces accounts
rather than a wallet, used by `importKeyfileAccounts`. There is nothing to
discard here (the accounts are already persisted against a stored signer), so it
only reports the cancellation, naming the `signerId` the work belonged to.

The base `LifecycleGuard` contract is documented under
[domains](DOMAINS.md#lifecycleguard-srcdomainslifecycleguardindexts).

### LifecycleOperationGuardService (`src/services/LifecycleOperationGuard/index.ts`)

The suspension switch behind `LifecycleGuard.runExclusive`. A
`ConcurrentOperationGuardService` with a single exclusive scope.

```ts
isSuspended(): boolean
runExclusiveAction<T>(operation: () => Promise<T>): Promise<T> // OperationsSuspendedError if already suspended
```

Each `LifecycleGuard` owns its own instance, so suspending one client does not
affect another. `LifecycleGuard.track` is decorated with `@EnsureNotSuspended`,
which reads `isSuspended()` and throws `OperationsSuspendedError` while an
exclusive action runs.

### KeyedLifecycleGuardService (`src/services/KeyedLifecycleGuard/index.ts`)

A map of `LifecycleGuard`s, one per key, created on first use.

```ts
track<T>(key: string, operation: () => Promise<T>): Promise<T>
drain(key: string, timeoutMs?: number): Promise<void>
hasPendingOperations(key: string): boolean
```

`ReservationAdapter` keeps one static instance keyed by signer id to track deploy
submissions across adapter instances: the adapter of a closed wallet is gone, but
its submission is still tracked under the signer id, so the adapter created by
the next `openWallet` can wait for it.

### SerialOperationQueue (`src/services/SerialOperationQueue/index.ts`)

Runs async operations strictly one after another.

```ts
run<T>(operation: () => Promise<T>): Promise<T>
```

Each operation starts after the previous one settles, whether it resolved or
rejected, and a failure is returned only to its own caller. `NetworkManager`
writes go through one module-level queue (the `@SerializeNetworkWrite`
decorator), which is what keeps two concurrent network writes from both passing
the duplicate check.

### ConcurrentOperationGuardService (`src/services/ConcurrentOperationGuard/index.ts`)

Generic mutual exclusion over named keys. An `ItemManager<TOwner>` where a present
key means "an operation owns this right now".

```ts
class ConcurrentOperationGuardService<TOwner = string> extends ItemManager<TOwner> {
    run<T>(
        reservations: Map<string, TOwner>,
        createConflictError: (conflictOwner: TOwner) => Error,
        operation: () => Promise<T>,
        scope?: IOperationScope<TOwner>,
    ): Promise<T>;

    hasExclusiveScope(key: string): boolean;
    hasScopeHolders(key: string): boolean;
}
```

`run` claims **all** keys atomically or none: it scans for a conflict first,
throws the caller's error when one is found, and otherwise registers every key,
runs the operation, and releases the keys in a `finally`. The owner value stored
under each key is what the error factory receives, so the rejection can name what
already holds the key rather than just reporting a generic clash.

**Scopes.** Plain keys are all-or-nothing: any two operations naming the same key
conflict. That is wrong for a whole class of cases where many operations may
proceed together but one must run alone — several accounts writing reservations
on one network are fine side by side, while wiping that network's reservations is
not. The optional `scope` adds a second, coarser layer of exclusion on top of the
keys:

```ts
enum OperationScopeMode {
    SHARED = "SHARED",
    EXCLUSIVE = "EXCLUSIVE",
}

interface IOperationScope<TOwner> {
    key: string;
    mode: OperationScopeMode;
    owner: TOwner;
}
```

This is a reader/writer lock. An exclusive holder blocks everything on that scope
key, shared or exclusive. A shared holder blocks only an exclusive claim, never
another shared one. Shared holders are tracked per acquisition under a unique
`Symbol`, so releases never collide between concurrent holders of the same scope
and the scope is only freed when the last of them is done. A scope conflict is
reported through the same `createConflictError` factory as a key conflict and is
checked first, so the coarser reason wins when both would apply.

The two predicates answer different questions. `hasExclusiveScope` asks whether a
writer holds the scope; `hasScopeHolders` asks whether *anyone* does, shared
readers included. The second one is what makes a shared scope observable without
taking it: `Wallet` keeps a `ConcurrentOperationGuardService<string>` keyed by
account id, every account operation runs in `SHARED` mode, and
`@EnsureAccountIsIdle` calls `hasScopeHolders` to refuse removing an account
while any operation on it is still running.

### WalletOperationGuardService (`src/services/WalletOperationGuard/index.ts`)

The wallet-specific guard, built on the generic one. A process-wide **singleton**
(`WalletOperationGuardService.getInstance()`) so every `WalletManager` and
`WalletPersistenceService` share one lock table.

```ts
WalletOperationGuardService.getInstance(): WalletOperationGuardService

runWalletCreation<T>(wallet: Wallet, operation: () => Promise<T>): Promise<T>
runWalletAction<T>(action: WalletAction, signerId: string, operation: () => Promise<T>): Promise<T>
```

Two key namespaces keep the two concerns apart:

- `runWalletCreation` reserves `SIGNER:<signerFingerprint>` plus
  `ACCOUNT:<accountFingerprint>` for every account of the wallet. A conflict means
  the same secret is already being created, and it surfaces as
  `DuplicateWalletError` or `DuplicateAccountError` depending on which key
  matched — the owner record carries `signerId` and, for accounts, `accountId`.
- `runWalletAction` reserves `<action>:<signerId>` and raises
  `WalletActionInProgressError`. `WalletAction` covers `OPEN`, `DERIVE_ACCOUNT`,
  and `SAVE_ACCOUNTS`, so opening a wallet twice, deriving two accounts at once,
  or importing two overlapping keyfile selections into the same signer all
  serialize instead of racing.

### ReservationOperationGuardService (`src/services/ReservationOperationGuard/index.ts`)

The reservation-specific guard, also built on the generic one and also a
process-wide **singleton**, so `ReservationAdapter` (one per wallet) and
`ReservationAdapterManager` share one lock table. Without a shared table, two
wallets could not be kept from wiping and writing the same network at once.

```ts
ReservationOperationGuardService.getInstance(): ReservationOperationGuardService

runReservationAction<T>(action: ReservationAction, target: IReservationOperationTarget, operation: () => Promise<T>): Promise<T>
runNetworkReservationAction<T>(action: ReservationAction, networkId: NetworkId, operation: () => Promise<T>): Promise<T>
hasNetworkScope(networkId: NetworkId): boolean
```

```ts
interface IReservationOperationTarget {
    accountId: string;
    networkId: NetworkId;
    deployId?: string;
    reservationId?: string;
}

interface IReservationOperationOwner {
    action: ReservationAction;
    networkId: NetworkId;
    accountId?: string;
}
```

`runReservationAction` is the per-account path, used by `add`, `update`,
`remove`, `transfer`, and `deploy`. It claims up to three keys at once, all
prefixed `RESERVATION:`:

| Key | Always claimed | What it prevents |
| --- | --- | --- |
| `RESERVATION:ACCOUNT:<networkId>:<accountId>` | yes | two actions on one account's funds on one network, so two balance checks cannot both pass against the same money |
| `RESERVATION:DEPLOY:<networkId>:<deployId>` | when a deploy id is known | two reservations racing to claim the same deploy |
| `RESERVATION:<reservationId>` | when an existing reservation is targeted | an update racing a removal of the same record |

On top of those it takes a **shared** scope on
`RESERVATION:NETWORK:<networkId>`, which is what makes per-account work parallel
across accounts but still mutually exclusive with a network-wide operation.

`runNetworkReservationAction` is the network-wide path, used through
`ReservationAdapterManager.runExclusiveNetworkAction` by `Client.updateNetwork`
and `Client.removeNetwork`. It claims **no** per-account keys and instead takes
an **exclusive** scope on the same network key, so it waits for nothing in
particular but excludes every per-account action for its duration.

Conflicts surface as `ReservationActionInProgressError`, carrying the action that
already holds the key, its network, and its account when the conflict is
per-account.

---

## Read models

### CollectionQueryService (`src/services/CollectionQuery/index.ts`)

Generic in-memory sorting and pagination over any array. Pure and static — no
state, no I/O.

```ts
CollectionQueryService.sortByComparator<TItem>(items, comparator): TItem[]
CollectionQueryService.sortByDate<TItem>(items, getDate: (item) => Date, order?: Order): TItem[]
CollectionQueryService.mergeSorted<TItem>(primary, secondary, comparator): TItem[]
CollectionQueryService.slice<TItem>(items, pagination?: Pagination): TItem[]
```

Both sorts copy the input instead of mutating it; `sortByDate` defaults to
`"desc"`. `mergeSorted` interleaves two lists that are **already sorted by the
same comparator**, keeping `primary` ahead of `secondary` on ties. `slice`
applies `offset` / `limit`, where an absent `limit` means "to the end".

### TransactionsHistoryAggregator (`src/services/TransactionsHistoryAggregator/index.ts`)

Merges indexed history with the pending transactions for
`Client.getTransactionsHistory`: local reservation rows plus, on the Rust
profile, the indexer's pending deploys. Pure and static — no state, no I/O.

```ts
TransactionsHistoryAggregator.mergePendingTransactions(
    local: Transaction[],
    indexed: Transaction[],
    networkId: NetworkId,
): Transaction[]

TransactionsHistoryAggregator.paginatePendingTransactions(
    pending: Transaction[],
    networkId: NetworkId,
    pagination?: Pagination,
): Transaction[]

TransactionsHistoryAggregator.createHistoryWindow(
    pending: Transaction[],
    networkId: NetworkId,
    pagination?: Pagination,
): ITransactionsHistoryWindow

TransactionsHistoryAggregator.mergeHistoryPage(
    historyWindow: ITransactionsHistoryWindow,
    executed: Transaction[],
): Transaction[]

interface ITransactionsHistoryWindow {
    pendingTransactions: Transaction[];
    executedPagination: Pagination;
    pageOffset: number;
    pageLimit?: number;
}
```

Every entry point first drops pending rows belonging to another network and
sorts the rest newest-first. `mergePendingTransactions` combines local
reservations with indexer pending deploys by deploy id; the local row wins the
collision because it carries the recipient, amount and gas cost, and the result
is sorted newest-first. `paginatePendingTransactions` serves the pending-only
source and is a plain slice of that list.

A pending row is not necessarily newer than every indexed one — a reservation
lives up to its profile's reservation TTL (`RESERVATION_EXPIRATION_TIME` on
`scala`, `DEPLOY_PENDING_EXPIRATION_TIME` on `rust`), and the indexer keeps
returning older history — so the requested page cannot be split between the two
sources.
`createHistoryWindow` widens the indexer request instead: the executed offset is
the caller's offset minus the pending count (floored at `0`) and the executed
limit is the caller's limit plus the pending count, which guarantees the merged
window covers the requested page whatever the interleaving turns out to be.

`mergeHistoryPage` drops pending rows whose id already appears in the executed
page (a pending transaction id equals its deploy id, so an indexed row replaces
its pending twin), merges both sorted lists by `timestamp` descending, and
slices the caller's page out. Past the first page the slice offset is corrected
by `aheadCount` — the pending rows that sit newer than the indexer window that
came back, i.e. the ones earlier pages already consumed.

Both corrections cover the **pending** side only. The executed window this
service asks for is still subject to the indexer paging defect described under
[GraphqlParser](#known-limitation-offset-and-limit-are-applied-twice): past the
first page `transfers` and `deployments` are sliced independently, and no
widening or re-slicing here can rebuild rows the indexer never returned.

#### Eventual consistency of the pending → executed transition

The two sources are not updated by the same actor: a reservation is released
when `DeployStatusPoller` observes the deploy confirmed on the node, whereas the
executed side only shows the transaction once the indexer has ingested its
block. The client has no way to observe or bridge that lag, so a transaction can
briefly appear in neither source (reservation already released, row not yet
indexed) or in both (indexer ahead of the poller, reservation still alive).

Deduplication is per page, since only the executed rows of the current page are
available to compare against. Two twins that fall on different pages therefore
both survive. Transient cross-page duplicates are accepted for now — the
alternative is fetching the whole history to dedupe globally — and a reload once
the indexer has caught up resolves them.

---

## Persistence orchestration

### Persisted storage backups

```ts
ExportPersistedStorageService.exportPersistedStorage(passwordProvider: SecretsProvider, options?: IStorageFabricOptions): Promise<IPersistedStorageDump>
ImportPersistedStorageService.importPersistedStorage(source: unknown, passwordProvider: SecretsProvider, options?: IStorageFabricOptions): Promise<void>
StorageBootstrap.clear(storageOptions?: IStorageFabricOptions): Promise<void>
```

These operations open the selected storage driver directly and work without a
booted `Client`. Pass `browserStorageName` to select an IndexedDB database or
`nodeStorageDir` to select a Node.js directory. With no location supplied, they
use the database already bound to the wallet runtime, even after the client
closes. Before the runtime selects a database, they use the environment default
(`AppDatabase` or `./storage`). An explicit location applies to that operation
alone. Export reads the chosen source. Import and clear affect only the chosen
destination.

- Export returns an `asi-wallet-storage-dump` object (format version `1`). It
  stores the SDK's data tables together under the backup password. Existing
  wallet and reservation ciphertext remains encrypted inside the dump. The
  envelope exposes the format version, creation time, storage schema version,
  and any interrupted-migration marker. The encrypted content includes a copy
  of the schema version and migration marker that import checks against the
  envelope.
- Import accepts parsed data or a JSON string. It checks the format and storage
  versions, decrypts and validates the table records and their references, and
  checks the destination for existing records before restoring data. A dump
  with an interrupted migration or a newer schema is rejected. Export also
  rejects invalid records in a compatible, clean schema. A legacy custom
  network with a blank name is one example. Rename that network before export.
- `StorageAccessGuard` takes an exclusive lock for export, import, and clear
  on the selected database. Conflicting guarded access to the same database
  can raise `StorageBusyError`. Browser coordination uses a Web Lock per database
  where available, with an in-process fallback. Node.js coordinates across
  processes using a lock scoped to the resolved storage directory.
- If restore fails after starting to write, it rolls back its writes in the
  destination. If restore is interrupted, its marker blocks startup and export
  for that database. A subsequent import into the same database clears the
  incomplete restore before applying the validated dump.
- `StorageBootstrap.clear` explicitly deletes data from the SDK's tables and
  removes the schema record, even when startup fails. It refuses to clear a store
  with records in unrecognized tables. When clearing or restoring the wallet
  runtime's database, await `client.close()` first and create a fresh client
  afterwards to load the restored state.

### StorageBootstrap (`src/services/StorageBootstrap/index.ts`)

The ordered startup of the whole storage layer. `Client.create` calls it instead
of `StorageManager.init` directly. Startup binds the runtime's repositories,
schema metadata, and optional insensitive account cache to the same storage.

```ts
StorageBootstrap.init(options?: IStorageBootstrapOptions): Promise<void>
StorageBootstrap.clear(storageOptions?: IStorageFabricOptions): Promise<void>
StorageBootstrap.close(): void

interface IStorageBootstrapOptions {
    storageOptions?: IStorageFabricOptions;
    withInsensitiveCacheStorage?: boolean;
}
```

The order is the point:

1. Open the schema metadata table on its own. It has to be readable before
   anything else is touched. An unfinished import raises
   `PersistedStorageImportInterruptedError`.
2. `runner.assertCompatible()` — **before** any other table is created. A newer
   schema, a malformed migration chain, or an interrupted previous migration
   aborts here, while storage is still untouched.
3. Initialize `StorageManager` and, when the flag is set,
   `InsensitiveCacheStorageManager`.
4. `runner.run()` — apply pending migrations.

Checking compatibility before step 3 is what keeps a downgrade harmless: opening
a table can create it, so an SDK that cannot read the current schema must not
reach that code at all. `MIGRATABLE_TABLES` lists the tables the runner backs up
and restores; the metadata table is deliberately not among them.

### StorageMigrationRunner (`src/services/StorageMigrationRunner/`)

Applies schema migrations with a per-step backup and rollback. Split across
`runner.ts` (the engine) and `migrations.ts` (the declared list) to keep the
import cycle out.

```ts
new StorageMigrationRunner({ storage, metadataRepository, tables, migrations?, currentVersion? })

assertCompatible(): Promise<void>
run(): Promise<number> // returns the version storage ends on

interface IStorageMigration {
    version: number;
    description: string;
    resumable: boolean;
    run(storage: ITableService<ITableRecord>): Promise<void>;
}
```

`STORAGE_MIGRATIONS` is currently empty: `CURRENT_STORAGE_VERSION` and
`BASELINE_STORAGE_VERSION` are both `1`, so existing installs are already on the
supported version. The machinery is in place so the first real schema change does
not have to invent it under pressure.

**`assertCompatible` runs four checks**, in this order:

1. *Downgrade.* Stored version greater than `currentVersion` raises
   `StorageVersionDowngradeError`. Storage is left alone.
2. *Declared versions are valid.* Duplicate versions, or versions outside
   `BASELINE + 1 .. currentVersion`, raise `StorageMigrationChainError`. This is
   a defect in the SDK's own migration list.
3. *The chain has no gaps.* Every version between the stored one and the current
   one must have a migration, or `StorageMigrationChainError` again. A gap would
   mean silently skipping a schema step.
4. *A previous interruption is resumable.* A non-null `pendingVersion` means the
   last run stopped mid-migration; unless it is safe to retry, it raises
   `StorageMigrationInterruptedError` with the reason (`ROLLBACK_FAILED`,
   `MIGRATION_NOT_RESUMABLE`, `MIGRATION_NOT_FOUND`).

**Each migration step** is wrapped in a backup and rollback:

1. Snapshot every migratable table that currently exists, plus the table-name
   list.
2. Mark `pendingVersion` so a crash mid-step is detectable on the next start.
3. Run the migration, then `saveVersion` (which clears `pendingVersion`).
4. On failure, roll back: drop tables the migration created, restore every
   snapshotted table, then clear `pendingVersion`.

The rollback drops created tables **as well as** restoring rows, because a
migration that added a table and then failed would otherwise leave a table the
previous SDK build does not expect. The metadata table is excluded from that
cleanup for the obvious reason.

If the rollback itself fails, the failures are recorded in `rollbackFailure` and
`StorageMigrationRollbackError` is raised. That flag is sticky: every subsequent
start refuses to migrate, because storage now holds partially migrated data that
cannot be reasoned about. A successful rollback instead produces
`StorageMigrationFailedError` with `isStorageIntact: true`.

`run` writes `currentVersion` at the end even when no migration ran, which is how
fresh storage gets stamped on first use.

### StorageManager (`src/services/StorageManager/index.ts`)

Static façade over the four repositories (signers, accounts, transaction
reservations, custom networks) in the wallet runtime's selected database.
Signer secrets and reservations are encrypted on
write (the former with the wallet password, the latter with the signer's data
key); custom-network records are non-secret and stored as plaintext. Also
composes/decomposes the `Wallet` aggregate.

```ts
StorageManager.init(options?: IStorageFabricOptions): Promise<void>

// signers (encrypted secret + encrypted data key + plaintext fingerprint)
saveSigner / saveSigners / getSigner / getSigners / updateSigner / deleteSigner / deleteMultipleSigners
findSignerByFingerprint(fingerprint: string): Promise<ISignerStorageRecord | null>

// accounts
saveAccount / saveAccounts / getAccount / getAccounts / updateAccount / deleteAccount / deleteMultipleAccounts
getAccountsBySignerId(signerId: string): Promise<IAccountStorageRecord[]>
findAccountByFingerprint(fingerprint: string): Promise<IAccountStorageRecord | null>

// wallets (aggregate of signer + accounts)
saveWallet(options): Promise<void>
saveWallets(options[]): Promise<void[]>
getWallet({ signerId, passwordProvider }): Promise<Wallet>   // restores + decrypts
getWallets(): Promise<IWalletStorageData[]>                  // public metadata

// reservations (encrypted with the signer data key)
saveTransactionReservation({ id, networkId, signerId, encryptedData }) /
getTransactionReservationsBySignerId(signerId) /
updateTransactionReservation / deleteTransactionReservation / deleteMultipleTransactionReservations /
deleteTransactionReservationsBySignerId(signerId) // used when a wallet is deleted

// custom networks
getCustomNetworks(): Promise<IPersistedNetworkRecord[]> // no isDefault: restore assigns it
saveCustomNetwork(network: INetworkRecordInput): Promise<void>   // accepts a config without nativeTokenDecimals
updateCustomNetwork(network: INetworkRecordInput): Promise<void>
deleteCustomNetwork(id: NetworkId): Promise<void>

clear(): Promise<void>
close(): void
```

Signer and account records carry a plaintext `fingerprint` next to the encrypted
payload. That is what the two `find*ByFingerprint` lookups match on, and it is
why duplicate detection works while every wallet is closed — nothing has to be
decrypted to answer "is this secret already stored?". The fingerprint is a
one-way hash of public material only; see
[KeyFingerprintService](#keyfingerprintservice-srcserviceskeyfingerprintindexts).

`getAccountsBySignerId` and `getTransactionReservationsBySignerId` now resolve
inside their repositories through `getByFilter` rather than by reading every row
and filtering in the manager.

### NetworkManager (`src/services/NetworkManager/index.ts`)

Static orchestrator for the runtime network registry. Bridges the live
`ApiClientManager` registry to `StorageManager` persistence so custom networks
survive reloads. Delegated to by `Client`'s network methods.

```ts
NetworkManager.initialize(networksConfig: TNetworksConfig, defaultNetwork?: NetworkName): Promise<void>
// loads persisted custom networks, then ApiClientManager.initialize(built-ins, custom, default)

addNetwork(name: NetworkName, config: INetworkConfig): Promise<INetworkRecord> // @SerializeNetworkWrite
updateNetwork(id: NetworkId, update: INetworkUpdate): Promise<void>            // @EnsureNetworkIsIdle @SerializeNetworkWrite
removeNetwork(id: NetworkId): Promise<INetworkRecord>                          // @EnsureNetworkIsIdle @SerializeNetworkWrite
```

Every write follows the same order: build and validate the new record with the
network fabric (`createNetworkRecord` / `createUpdatedNetworkRecord`), write it
to storage, and only then apply it to the live registry
(`ApiClientManager.applyNetwork`, or `removeNetwork` for a removal). A storage
failure therefore leaves the registry untouched, and `Client` emits
`networksChanged` only after the whole write succeeded.

`@SerializeNetworkWrite` runs all three writes through one module-level
[SerialOperationQueue](#serialoperationqueue-srcservicesserialoperationqueueindexts),
so the name and config uniqueness check of one write always sees the result of
the write before it. `@EnsureNetworkIsIdle` sits **outside** the queue: a busy
network is refused with `NetworkBusyError` immediately, not after the queued
writes ahead of it have finished.

Built-in networks are never persisted or mutated here; only custom networks flow
through storage. The fabric refuses to update a built-in record, and
`NetworkConfigProvider.set` refuses to store one (see `DOMAINS.md`).

Because the record is validated before it is persisted, a stored config always
carries a validated `nodeApiProfile` and the resolved `nativeTokenDecimals` (8
when the caller did not set it); only rows stored before that field existed lack
it. On startup, malformed custom network rows are skipped with a warning and
left in storage.

### InsensitiveCacheStorageManager (`src/services/InsensitiveCacheStorageManager/index.ts`)

Static façade over `InsensitiveCacheStorageRepository`. Opt-in via the
`withInsensitiveCacheStorage` client flag; caches non-secret account data
(`{ id, address, publicKey }`) so addresses can be listed while wallets are locked.

The SDK reconciles the cache with persisted accounts when
`Client.getInsensitiveAccountsData()` reads it. It also repairs missing or
stale entries for available accounts when a wallet opens. Recovery uses the
live account when available and verifies existing cached public keys against
stored account fingerprints. Removed and hidden accounts are filtered from
results even if a stale entry could not be deleted. Cache recovery and clear
are coordinated so that a late write cannot repopulate the cleared cache.

```ts
init(): Promise<void>
save(record: IInsensitiveCacheRecord): Promise<void>
get(id): Promise<IInsensitiveCacheRecord | null>
getAll(): Promise<IInsensitiveCacheRecord[]>
update(id, updates): Promise<void>
delete(id): Promise<void>
deleteAll(ids: string[]): Promise<void>
clear(): Promise<void>
close(): void
```

### InsensitiveCacheStorageSerializer (`src/services/InsensitiveCacheStorageSerializer/index.ts`)

```ts
InsensitiveCacheStorageSerializer.serialize(account: Account): IInsensitiveCacheRecord
```

---

## Keyfiles

Four services split one flow into layers that can be reasoned about separately:
`KeyfileSerializer` decides the on-disk shape, `ExportKeyfileService` and
`ImportKeyfileService` own the two directions of the boundary, and
`WalletImportService` turns a validated keyfile into a decision about what the
caller should do with it. `Client` only calls the last one.

The two keyfile kinds and the public entry points are described in
[Client keyfile export & import](DOMAINS.md#keyfile-export--import).

### KeyfileSerializer (`src/services/KeyfileSerializer/index.ts`)

The single place that decides what a keyfile contains.

```ts
KeyfileSerializer.serializeAccount(account: Account): IKeyfileAccount            // { name, address, index }
KeyfileSerializer.serializeWalletAccount(account: Account): IKeyfileWalletAccount // { name, index }
KeyfileSerializer.serializeWallet(wallet, passwordProvider): Promise<IKeyfileWallet>
```

```ts
interface IKeyfileWallet {
    walletType: WalletTypes;
    encryptedPrivateData: EncryptedData; // the signer's stored ciphertext, reused as-is
    encryptedAccounts: EncryptedData;    // the account list, encrypted under the password
}
```

Two details carry the security properties of the whole feature:

- `encryptedPrivateData` is the signer's **existing** `encryptedSecret`, copied
  out unchanged. Export never decrypts the secret, so no plaintext key exists at
  any point during it.
- The account list is encrypted rather than stored in the clear. A wallet
  keyfile therefore leaks neither keys nor how many accounts a wallet has or at
  which indexes, which would otherwise be a usable fingerprint of the owner.

Note the asymmetry between the two account shapes: a wallet keyfile stores
`{ name, index }` **without** the address, because the address is re-derived from
the secret on import and storing it would be redundant data to keep consistent.
The standalone account keyfile stores the address precisely because it has no
secret to derive it from.

### ExportKeyfileService (`src/services/ExportKeyfileService/index.ts`)

Builds keyfile envelopes and serializes transaction exports. Replaces the former
`ExportService`.

```ts
ExportKeyfileService.exportAccountKeyfile(account: Account): IAccountKeyfile
ExportKeyfileService.exportWalletKeyfile(wallet, passwordProvider, persistedNextDerivationIndex?): Promise<IWalletKeyfile>
ExportKeyfileService.exportTransactions(transactions: Transaction[], format?: ExportFormat): string
ExportKeyfileService.transactionsToCsv(transactions: Transaction[]): string
ExportKeyfileService.toJSON(data: unknown): string
```

Every keyfile gets the same envelope: `{ version, type, timestamp }`, where
`type` is a `KeyfileTypes` member. `version` is `ASI_WALLET_KEYFILE_VERSION` and
import refuses anything else.

`exportWalletKeyfile` checks the password through `Wallet.isPasswordValid`
**before** serializing and throws `InvalidKeyfilePasswordError` on a mismatch, so
a wrong password produces a precise error rather than a half-built file. Any
other serialization failure is normalized to `InvalidKeyfileError`, whose message
now names the underlying reason through `getErrorMessage` instead of the flat
`Wallet keyfile cannot be created` — the error class stays the same, so the
taxonomy is unchanged, but a failed export is diagnosable.

Export takes a wallet guard scoped to the signer, so conflicting account
mutations, imports, and wallet removal can raise `WalletActionInProgressError`.
For HD wallets, export carries the higher of the wallet's counter and the
persisted counter supplied by the client.

The keyfile builders return objects; only `exportTransactions` returns a string
(pretty-printed JSON by default, or CSV built from `TRANSACTIONS_CSV_HEADERS`
with RFC-4180 quoting). `toJSON` is exposed so a caller that wants a downloadable
file gets the same 2-space formatting the SDK uses. CSV cells starting with
`=`, `+`, `-`, `@`, a tab, or a carriage return are prefixed with an
apostrophe before CSV quoting to prevent spreadsheet formula interpretation.
JSON preserves the original field values.

### ImportKeyfileService (`src/services/ImportKeyfileService/index.ts`)

The parsing and decryption half of the boundary. Every failure here is a typed
keyfile error.

```ts
ImportKeyfileService.fromJSON(source: string): unknown
ImportKeyfileService.parseWalletKeyfile(source: unknown): IWalletKeyfile
ImportKeyfileService.decryptKeyfileAccounts(keyfile, passwordProvider): Promise<IKeyfileWalletAccount[]>
ImportKeyfileService.toImportPayload(keyfile, passwordProvider, options?): Promise<IImportKeyfileWalletPayload>
ImportKeyfileService.decryptKeyfileSecret(walletType, encryptedSecret, passwordProvider): Promise<TDecryptedSecret>
```

`parseWalletKeyfile` accepts either a parsed object or a raw JSON string and
validates the envelope type, the version, the wallet type, and both encrypted
sections. `decryptKeyfileAccounts` then validates the decrypted list — its size,
the shape and the semantics of every account, and duplicate indexes. The account
rules (1 to `MAX_KEYFILE_ACCOUNTS` accounts, non-blank names of at most
`MAX_KEYFILE_ACCOUNT_NAME_LENGTH` characters, HD indexes inside the BIP-32
range, no index on a private-key account, exactly one account in a private-key
keyfile) are listed in
[Importing a wallet keyfile](DOMAINS.md#importing-a-wallet-keyfile).

Both checks live in `@utils/validators` as `validateWalletKeyfile` and
`validateWalletKeyfileAccounts` (see
[Validators](UTILS.md#validators-srcutilsvalidatorsindexts)); this service calls
them and turns a failed result into `InvalidKeyfileError` with the validator's
message. They import only types and leaf modules (`@config`, `Bip44Path`,
`WalletTypes`), so moving them back into utils did not reintroduce the import
cycles that once kept them private here.

`toImportPayload` narrows the accounts to `options.accountIndexes` when given.
An empty array and an index the keyfile does not declare are both rejected with
`InvalidKeyfileError`, the latter naming the missing indexes, so a selection
built against a stale preview fails loudly instead of importing a subset.

`decryptKeyfileSecret` cross-checks the decrypted secret against the declared
`walletType`: an HD keyfile must decrypt to a seed, a private-key keyfile to a
private key. A mismatch is a tampered or corrupted file, not a usable wallet.

Throughout, a failed decrypt becomes `InvalidKeyfilePasswordError` and a failed
structural check becomes `InvalidKeyfileError` — the split a UI needs to decide
between re-prompting for the password and rejecting the file. The translation is
now narrow: only `InvalidPasswordError` from the crypto layer becomes
`InvalidKeyfilePasswordError`, while a `CorruptedDataError` or a storage failure
propagates as itself. Catching everything as a bad password would have told the
user to retype a correct password against a damaged file forever.

### WalletImportService (`src/services/WalletImport/index.ts`)

Turns a keyfile into a decision. This is the layer `Client` talks to.

```ts
WalletImportService.previewKeyfileImport(source, passwordProvider): Promise<Omit<IKeyfileImportPreview, "isExistingWalletOpen">>
WalletImportService.prepareKeyfileImport(source, passwordProvider, options?): Promise<IKeyfileImportPlan>
WalletImportService.prepareKeyfileAccountsImport(source, passwordProvider, options?): Promise<IKeyfileAccountsImportPlan>
```

All three share one private `resolveKeyfileImport`, which parses, decrypts,
builds a `SecretsProvider` over the decrypted secret, and looks the secret up in
storage by fingerprint. That single lookup is what the three entry points then
interpret differently:

| Entry point | Secret already stored | Secret unknown |
| --- | --- | --- |
| `previewKeyfileImport` | reports `existingSignerId` | reports `null` |
| `prepareKeyfileImport` | throws `DuplicateWalletError` | returns the plan |
| `prepareKeyfileAccountsImport` | returns the plan plus `signerId` | throws `KeyfileWalletNotFoundError` |

A private-key keyfile whose secret is already stored is rejected inside
`resolveKeyfileImport` itself, before the split: a private-key wallet has exactly
one account, so there is no "add accounts to the existing wallet" case for it.

`previewKeyfileImport` derives every declared account through `AccountsService`
and checks each one's fingerprint against storage, marking it `new` or
`already-imported` with the existing account id. Nothing is persisted, so a
preview is safe to run on any file the user drops in.

`Client` adds the one fact this service cannot know — whether the existing wallet
is currently **open** — and returns the completed `IKeyfileImportPreview`.

### WalletUniquenessService (`src/services/WalletUniqueness/index.ts`)

The one place that answers "is this key already stored?".

```ts
WalletUniquenessService.findSignerBySecret(secretProvider): Promise<ISignerStorageRecord | null>
WalletUniquenessService.findExistingAccount(account): Promise<IAccountStorageRecord | null>
WalletUniquenessService.assertAccountIsNotDuplicate(account): Promise<void>
WalletUniquenessService.assertWalletIsNotDuplicate(wallet): Promise<void>
```

The lookups are fingerprint-based, so they work while every wallet is closed and
never decrypt stored data. `findSignerBySecret` fingerprints a decrypted secret
through `KeyFingerprintService.fromSecret`, which is what lets keyfile import ask
"does this secret already exist?" before creating anything. When that finds
nothing, it falls back to `LegacyFingerprintService.findSignerBySecret`, so an HD
signer that still carries a legacy fingerprint is found as long as its root HD
path matches. The fallback is marked `TODO(next-major)` and goes away with the
legacy service.

### LegacyFingerprintService (`src/services/LegacyFingerprint/index.ts`)

Transitional support for HD signers stored by `v2.0.0` and earlier, whose
fingerprint was computed from the mnemonic alone
(`KeyFingerprintService.fromMnemonic`) and ignores the root HD path.

```ts
LegacyFingerprintService.upgradeSignerFingerprint(wallet): Promise<void>
LegacyFingerprintService.findSignerBySecret(secret: TDecryptedSecret): Promise<ISignerStorageRecord | null>
LegacyFingerprintService.assertWalletIsNotLegacyDuplicate(wallet, passwordProvider): Promise<void>
```

- `upgradeSignerFingerprint` compares the stored fingerprint with the one the
  restored signer carries and rewrites the record when they differ. Called by
  `WalletManager.open`.
- `findSignerBySecret` looks a decrypted HD secret up by its legacy fingerprint.
  A legacy fingerprint matches every root path of a mnemonic, so a hit is
  confirmed by deriving the key of the stored account with the **lowest** index on
  the secret's root path and comparing it with that account's stored fingerprint.
  The lowest index is used because index `0` may have been removed. A signer with
  no indexed accounts is accepted as a match, since there is nothing to compare
  against (this only happens with a damaged record). Private-key secrets always
  return `null`: their fingerprint formula did not change.
- `assertWalletIsNotLegacyDuplicate` is the same lookup on the create and import
  path, raising `DuplicateWalletError` with the legacy signer's id.

The whole service is marked `TODO(next-major)`: it is removed, together with
`KeyFingerprintService.fromMnemonic`, the `walletFingerprintUpgraded` event, and
the fallbacks in `WalletUniquenessService`, `WalletManager`, and `Wallet.restore`,
once every stored HD signer can be assumed to carry the new fingerprint.

The `assert*` variants raise `DuplicateWalletError` / `DuplicateAccountError`
naming the existing owner. This logic was previously private to `WalletManager`;
it moved here because keyfile import, account import, and wallet creation all
need it and must agree on the answer.

### WalletPersistenceService (`src/services/WalletPersistence/index.ts`)

Creates and persists accounts against an existing signer, without going through a
`Wallet` aggregate.

```ts
WalletPersistenceService.createAccounts(signerId, accounts: TCreateAccountPayload[], secretProvider): Promise<Account[]>
WalletPersistenceService.saveAccounts(signerId, accounts: Account[]): Promise<void>
```

This is the path `Client.importKeyfileAccounts` uses, and it exists because that
import must work whether or not the target wallet is currently open. Writing
through storage rather than through the in-memory wallet means a closed wallet
receives its new accounts just as well; `Client` separately updates the wallet in
memory when it happens to be open.

`saveAccounts` runs inside `runWalletAction(SAVE_ACCOUNTS, signerId)` and
re-checks every account for duplicates **inside** the guard, so two concurrent
imports of overlapping selections cannot both pass their checks and then both
write.

---

## API services

Instantiated once by `ApiServiceRegistry` over an `ApiClientManager`.

None of them touch a transport client directly. Every node call goes through
`NodeApiAdapter`, resolved per call from the injected `NodeApiProvider`:

```ts
new DeployService(nodeApiProvider?: NodeApiProvider)
new BlockService(nodeApiProvider?: NodeApiProvider)
new AccountDataService(nodeApiProvider?: NodeApiProvider, apiClientManager?: ApiClientManager)
new AssetsService(deployService: DeployService, nodeApiProvider?: NodeApiProvider)
new TransactionService(deployService: DeployService, blockService: BlockService, nodeApiProvider?: NodeApiProvider)
```

Each declares a private getter so call sites read as ordinary API calls while
resolution stays per call — a stored adapter would freeze the profile of whichever
network was active when the registry was built:

```ts
private get api(): NodeApiAdapter {
    return this.nodeApiProvider.getApi();
}
```

`AccountDataService` also keeps an `ApiClientManager` because it needs
`getCurrentNetworkId()` for history mapping and `createNetworkContext` for a
history read of an explicit network. `AssetsService` and
`TransactionService` use the provider only to pick Rholang terms by profile, via a
`private get terms()`. The division of labour: the adapter shapes and sends the
request, the service owns response interpretation and its own fallbacks.

### DeployService (`src/services/DeployService/index.ts`)

Submits deploys and reads deploy status through the node API adapter.

```ts
submitSignedDeploy(signedDeploy: SignedResult): Promise<string>       // the acknowledged deployId
exploreDeployData(rholangCode: string): Promise<any>                  // returns result.expr
getDeploy(deployHash: string): Promise<any>
isDeployFinalized(deploy: IDeployInfo): Promise<boolean>              // NodeApiAdapter.isDeployFinalized of the active profile
getDeployStatus(deployHash: string): Promise<IDeployStatusResult>
```

```ts
enum DeployStatus {
    DEPLOYING,
    INCLUDED_IN_BLOCK,
    FINALIZED,
    CHECK_ERROR,
    REJECTED,
    EXPIRED,
    FAILED,
}
type IDeployStatusResult =
    | { status: DEPLOYING | INCLUDED_IN_BLOCK | FINALIZED }
    | { status: CHECK_ERROR; errorMessage: string }
    | { status: REJECTED | EXPIRED | FAILED; detail?: string };
```

`submitSignedDeploy` and `exploreDeployData` throw `ApiRequestError`
(`source: ApiSource.NODE`) or one of its subclasses instead of a
`DeployService.*: <message>` string, so a caller can tell a node failure from a
validation failure without parsing text.

`submitSignedDeploy` returns the deploy id the node acknowledged, after checking
it against the signature (case-insensitive); HTTP `409` `duplicate_deploy`
returns the signature, because the node already has the deploy. It no longer
resolves to `undefined`: a missing, non-string or different id in a successful
answer throws `DeploySubmissionUnknownError`. A failed request is classified
from the node's status and `error` code into `DeployAdmissionRefusedError`,
`DeployQueueRefusedError` (with `retryAfterMs` from `Retry-After` and
`queueCause` from the body), `DeployRefusedError`, a plain
`DeploySubmissionRejectedError` for any other `4xx`, or
`DeploySubmissionUnknownError` when the deploy may still have been accepted.
The refusal `reason`, the plain `DeploySubmissionRejectedError` included, is the
node's `message` when the body has one. The full
order is under
[CustomError](DOMAINS.md#customerror-srcdomainscustomerrorindexts). The service
submits once and never resends.
`NodeApiAdapter.getDeployStatus` fills `errorMessage` through `getErrorMessage`,
so a `CHECK_ERROR` never carries `[object Object]` or an empty string.

Finalization depends on the profile: `scala` compares `faultTolerance` with
`SCALA_FAULT_TOLERANCE_THRESHOLD`, `rust` requires
`finalizationState === "Finalized"`. On `rust`, `getDeployStatus` also asks the
validator for its verdict and can return `REJECTED`, `EXPIRED` or `FAILED` (see
[NodeApiAdapter](DOMAINS.md#nodeapiadapter-srcdomainsnodeapiadapterindexts-nodeapiadapterscala-nodeapiadapterrust)).

### BlockService (`src/services/BlockService/index.ts`)

```ts
getBlock(blockHash: string): Promise<string>          // block info
getLatestBlock(): Promise<IBlockDto>
getLatestBlockNumber(): Promise<number>               // INVALID_BLOCK_NUMBER on failure
isValidatorActive(): Promise<boolean>
```

`getLatestBlockNumber` delegates to `NodeApiAdapter.getLatestBlockNumber`, which
knows where the number lives for the profile (flat `blockNumber` of
`/api/blocks` on `scala`, `blockInfo.blockNumber` of `/api/blocks/1?view=summary`
on `rust`). Any failure, a Rust validation error included, becomes
`INVALID_BLOCK_NUMBER`, and signing refuses that value. `getLatestBlock` reads
`/api/blocks` without a depth, as before; it is no longer on the signing path.

### AccountDataService (`src/services/AccountDataService/index.ts`)

Reads and maps transaction history (transfers + deployments) and pending
deploys from the indexer. Recoverable network/CORS errors are swallowed and
return an empty list.

```ts
getTransactionHistory(address: string, publicKey: string, pagination?: Pagination, networkId?: NetworkId): Promise<Transaction[]>
getPendingDeployTransactions(address: string, publicKey: string, pagination?: Pagination, networkId?: NetworkId): Promise<Transaction[]>
```

Without `networkId` the history is read through the injected `NodeApiProvider`
and mapped to the current network id. With an explicit `networkId` it is read
through `ApiClientManager.createNetworkContext(networkId)`, so the request goes
to that network's indexer and the rows carry that network id, whichever network
is selected. `Client.getTransactionsHistory` passes the network it merges
pending rows for, so both halves of the history come from the same network.

`getPendingDeployTransactions` maps `pending_deploys` rows to pending
`Transaction` rows with `type: "deploy"`, because the endpoint exposes the
deployer and term but no decoded transfer recipient or amount. The profile
adapter decides whether the request is made: Rust forwards it to
`IndexerClient`, Scala resolves an empty result without touching the indexer.

### AssetsService (`src/services/AssetsService/index.ts`)

Balance reads via an exploratory deploy.

```ts
getNativeBalance(address: Address, options?: IReadOptions): Promise<IBalanceData>
getBalance(address: Address, asset: Asset, options?: IReadOptions): Promise<IBalanceData> // { amount: bigint; asset }
```

Validates the address first. Both methods build the balance term using the
service's `NodeApiProvider`. `getNativeBalance` also uses that provider's
current network to construct the returned native asset with the correct
precision.

**The zero-balance fallback is gone.** A read that cannot be trusted now throws
`BalanceUnavailableError` (status `502`) carrying the address and a reason, so
"no funds" and "the node did not answer" are no longer the same value. Four cases
raise it:

- the exploratory deploy itself fails (transport, node error) — the reason is the
  underlying message, read through `getErrorMessage` so a silent failure still
  names the node api rather than producing an empty string;
- the node answers with `ExprString`, which is how the vault reports its own
  error; the reason is the vault's message when it is a non-empty string, and
  "the vault returned an empty or malformed error" otherwise;
- `ExprInt` or `ExprBigInt` carries an invalid amount. The service accepts a
  non-negative safe integer number or a canonical decimal integer string in
  `0 … MAX_UINT256`. It rejects negative zero and malformed values, including
  fractional and exponent notation preserved by the exploratory response
  parser;
- no expression comes back at all, or the expression is `null`.

Only a genuine `ExprInt` or `ExprBigInt` amount resolves. The Rust node may
return the balance as `ExprBigInt` and as a decimal string, even for small
values; both forms are read exactly, without passing through `Number`. Callers that previously relied on a
falsy balance to mean "empty account" have to handle the error explicitly.

### TransactionService (`src/services/TransactionService/index.ts`)

Builds, signs and submits deploys end to end.

```ts
transfer(payload: ITransferPayload): Promise<string>                  // signTransfer + submitSignedDeploy
deploy(payload: IDeployPayload): Promise<string>                      // signDeploy + submitSignedDeploy
signTransfer(payload: ITransferPayload): Promise<SignedResult>        // signs a transfer without submitting
signDeploy(payload: IDeployPayload): Promise<SignedResult>            // signs without submitting
submitSignedDeploy(signedDeploy: SignedResult): Promise<string>       // returns the submitted deployId
```

`transfer` builds its term with `this.terms.createTransferDeploy(...)`, so the
vault contract follows the active network's profile. `deploy` takes the term from
the caller and does not touch the term factory.

```ts
interface ITransferDetails {
    to: Address;
    amount: bigint;
    asset: Asset;
    phloLimit?: number;
    phloPrice?: PhloPrice; // number | string | bigint
    shardId?: string;
}
interface ITransferPayload {
    walletType: WalletTypes;
    account: Account;
    signer: Signer;
    details: ITransferDetails;
    passwordProvider?: SecretsProvider; // optional when a signing session is active
}
interface IDeployPayload {
    walletType: WalletTypes;
    account: Account;
    signer: Signer;
    term: string;
    phloLimit?: number;
    phloPrice?: PhloPrice; // number | string | bigint
    shardId?: string;
    passwordProvider?: SecretsProvider; // optional when a signing session is active
}
```

`transfer` validates recipient + amount, then generates the transfer RhoLang;
`deploy` takes an arbitrary `term` from the caller.

`signDeploy` is the shared core and is now **public**, because a caller that
submits the deploy itself needs exactly this half: resolve the node API adapter
of the current network → resolve its signing shard and fee bounds
(`nodeApiProvider.getNetworkSession().getSigningParameters(shardId)`) →
validate the payload through `validateDeployPayload`
with the adapter's price bound, that minimum and that maximum (`ensureValid` turns a rejection
into a thrown error) → resolve the phlo values with `createDeployPhlo` (an overflowing
`phloLimit * phloPrice` is refused here, before any request) → read the latest
block number → build the appropriate `TSigningContext` (HD adds `index`) →
assemble the `DeployData` with the price in the adapter's format
(`toDeployPhloPrice`) → serialize with the adapter (`serializeDeployData`) +
`blake2b-256` hash + sign, and return the `SignedResult`. Defaults
`phloLimit` from config (or to the node maximum when it is lower), `phloPrice`
to the node minimum and `shardId` to the resolved shard, and sets
`validAfterBlockNumber` to the chain head minus one.

The adapter is resolved once per call, so the bound, the price format and the
signed bytes always belong to one profile. `TransactionService` itself does not
pin the network: a direct `transfer` / `deploy` call (outside `Client`,
`Wallet`, or `ReservationAdapter`, which run inside `runNetworkOperation`) must
not let the current network change between signing and submission, because a
deploy signed for one profile is refused by the node of the other.

`deploy` is `signDeploy` followed by `submitSignedDeploy`, which pushes the
signed envelope through `DeployService` and returns its result unchanged
(`DeployService` already fails with `DeploySubmissionUnknownError` when the
response carries no matching deploy id). `transfer` is the same split: `signTransfer` validates the recipient,
builds the transfer term, and signs it through `signDeploy`. Because validation
lives in `signDeploy`, every path that signs a deploy is validated the same way —
the ad-hoc phlo checks that used to sit in `transfer` are gone, along with the
"term must not be empty" check that only `deploy` performed.

`signTransfer` and `submitSignedDeploy` are public so that `ReservationAdapter`
can sign first, persist the reservation under the known deploy id, and submit
afterwards. A refusal (`DeploySubmissionRejectedError` and its
`DeployRefusalError` subclasses) is the signal the adapter uses to release the
reservation; `DeploySubmissionUnknownError` keeps it, and the adapter watches
the locally signed deploy id.

### DeployStatusPoller (`src/services/DeployStatusPoller/index.ts`)

Polls a deploy until it is finalized, gets a verdict, or times out. Extends `ApiWorker`, so it is
constructed with the `INetworkContext` of the network the deploy was submitted
to and keeps polling that network even after the active one changes.

```ts
new DeployStatusPoller(networkContext: INetworkContextInput)

watch(deployId, callbacks?: IDeployWatchCallbacks, options?: IDeployWatchOptions): IDeployWatchHandle
waitFor(deployId, options?: IDeployWatchOptions): Promise<IDeployConfirmedResult>
```

```ts
interface IDeployWatchCallbacks {
    onSnapshot?: (snapshot: IDeployMonitorSnapshot) => void; // Rust monitor
    onConfirmed?: (result: IDeployConfirmedResult) => void;
    onError?: (error: Error) => void;
    onStatus?: (status: IDeployStatusResult, deployId: string) => void;
    onVerdict?: (error: DeployVerdictError) => void;
}

interface IDeployWatchOptions {
    startedAtMs?: number;
    initialIntervalMs?: number;
    intervalMs?: number; // @deprecated, use initialIntervalMs for adaptive polling
    timeoutMs?: number;
}
```

`IDeployWatchHandle = { cancel(): void; done: Promise<IDeployConfirmedResult> }`.
Standalone watches default to a 5-second fixed interval and a 180-second
timeout. An explicit `intervalMs` keeps a fixed cadence. A positive, finite
`initialIntervalMs` sets the delay before the second primary check and enables
adaptive polling, taking precedence over `intervalMs`. `startedAtMs` supplies
the operation's creation timestamp for the adaptive schedule. Rust reservation
watches use adaptive polling by default, take their age from the reservation's
original timestamp, and use its remaining lifetime for their timeout.

| Deploy age | Adaptive validator interval | Adaptive observer interval |
| --- | ---: | ---: |
| Under 30 seconds | 5 s | 15 s |
| 30 to under 60 seconds | 10 s | 30 s |
| 60 to under 180 seconds | 15 s | 30 s |
| 180 seconds and later | 30 s | 60 s |

Rust watches check the validator and observer independently, with at most one
outstanding request per source. A new validator `Finalized` or `Failed` hint
prompts an observer check. If the validator is unavailable, the observer can
take over at the faster cadence. A final observer check for adaptive or
reservation watches respects active rate-limit pauses and the watch deadline.
Scala uses only the observer and follows the primary cadence when adaptive
polling is enabled.

The Rust monitor is shared across active subscriptions for the same deploy ID,
network ID, and connection revision. `onSnapshot` receives the current snapshot
and subsequent changes, with `deployId`, `networkId`, `result`, `source`
(`observer`, `validator`, or `null`), and an optional `blockHash`. Each handle
has its own callbacks and deadline. Cancelling one ends that subscription with
`DeployWatchCancelledError` and leaves peer watches running. The monitor stops
when its last subscriber leaves or a terminal result settles the active watches.

The timeout is a timer of its own (`setLongTimeout`), so it fires on time even
while a status request is still outstanding, and a timeout above
`MAX_TIMER_DELAY_MS` (about 24.8 days, or `Infinity`) does not fire early.

Deploy status comes from the node, which runs ahead of the indexer that serves
transaction history: a deploy is confirmed here before the transaction shows up
in `Client.getTransactionsHistory`.

A status `REJECTED`, `EXPIRED` or `FAILED` (on `rust`, from the observer or the
validator, see
[NodeApiAdapter](DOMAINS.md#nodeapiadapter-srcdomainsnodeapiadapterindexts-nodeapiadapterscala-nodeapiadapterrust))
is a verdict: the watch stops, calls `onVerdict` and then `onError` with the same
`DeployVerdictError`, and rejects `done` with it. The verdict releases the
reservation (see `onReleased` above). A `Failed` deploy was executed and may
have consumed phlo, so until the node reports the charge the available balance
can exceed the on-chain balance by that fee.

The other ways a watch ends badly are distinct types too. Exhausting the timeout
raises `DeployTimeoutError` (`408`) carrying the `deployId` and `timeoutMs`, and
its message says the deploy may still be processed — a timeout here means the
poller stopped looking, not that the deploy failed. A poll that throws propagates
the original error when it already carries a readable message, and is otherwise
wrapped in `ApiRequestError` naming the deploy it was watching. In both cases the
reservation is not released; see `onFailed` above.

Every callback is called in isolation (`runProtected`, a failure goes to
`console.error`), so a throwing or rejecting `onStatus`, `onVerdict`,
`onConfirmed` or `onError` cannot leave the watch hanging: `done` always settles
with the original result or error.

### Rust node read rate limits

`ReadRateLimiter` shares HTTP `429` pauses across Rust validator and observer
requests by URL origin. Set `Client.create({ ..., readRateLimitKey })` with a
`(url: URL) => string` grouping function when separate origins share one rate
limit. The limiter uses a valid `Retry-After` header (seconds or an HTTP date)
and applies increasing delays when the header is missing or invalid.

Foreground reads return an error during an active pause. SDK background watches
stagger their next requests and keep their existing deadlines. Consumers with
their own loop can pass `{ background: true, schedule }` to `getBalance`,
`getAvailableBalance`, or `exploreDeploy`, retaining the same schedule object for
the life of the loop. `ApiRequestError` from an exploratory deploy and
`BalanceUnavailableError` from a balance read can carry `retryAtMs` for the
shared pause and `resumeAtMs` for the caller's next attempt. A Rust deploy
submission that hits `429` also updates the pause for later reads. Submissions
are sent immediately and any retry is the caller's responsibility.

### GraphqlParser (`src/services/GraphqlParser/`)

Anti-corruption layer between the indexer's GraphQL shape and the domain
`Transaction`.

```ts
GraphqlParser.createTransactionHistoryRequest(address, publicKey, pagination?): { query, variables }
GraphqlParser.mapTransactionHistory(data, address, networkId): Transaction[]
GraphqlParser.createPendingDeploysRequest(address, publicKey, pagination?): { query, variables }
GraphqlParser.mapPendingDeploys(data, networkId): Transaction[]
GraphqlParser.unwrapGraphqlEnvelope<T>(response): GraphqlEnvelope<T>
GraphqlParser.isRecoverableNetworkError(error): boolean
```

`mapTransactionHistory` maps both the `transfers` and the `deployments` returned by
the single history query into `Transaction[]`, de-duplicating by deploy id (a
transfer wins over its matching deployment, but inherits the deployment's block
hash) and sorting by timestamp descending. Deployment-only rows map to
`type: "deploy"`.

`createPendingDeploysRequest` builds the indexer query for the `pending_deploys`
collection: it filters with `_or` over `deployer` (public key) and
`deployer_address` (account address), orders by `timestamp` descending, and
passes `offset` / `limit` when supplied. The shape comes from the indexer
`pending_deploys` table and its documented GraphQL example. `mapPendingDeploys`
maps `sig`, `deployer`, `timestamp` and `term` to pending `Transaction` rows,
drops rows without a signature or deployer, de-duplicates by `sig`, and sorts
newest-first. Every mapped row is `type: "deploy"` because the endpoint does not
carry decoded transfer details.

`mapper.ts` maps a `RawTransfer` to `Transaction` (robust timestamp parsing).
`send` versus `receive` is decided by `resolveTransferType(from, viewerAddress)`
from `@utils/functions`, the same helper the reservation fabric uses to render a
pending row, so an indexed transfer and its pending twin cannot disagree about
direction. `queryOptions.ts` defines `Pagination` (`{ offset?, limit? }`),
`Order`, and `QueryOptions`.

Amounts (`amount_asi`, gas) are display strings in ASI and are passed on as the
indexer returns them, without rounding: a string must be a decimal
(`DECIMAL_REGEX`) and is kept verbatim, including trailing zeros (the Testnet
indexer returns 77 fractional digits); a JSON number, which the DevNet indexer
still returns, is turned into a string only when it is finite and within
`Number.MAX_SAFE_INTEGER` (`TODO`: accept strings only once that indexer
switches). Anything else maps to `undefined`. Trimming trailing zeros for display
is left to the consumer.

#### Known limitation: offset and limit are applied twice

`createTransactionHistoryRequest` builds a single query, but `$offset` and
`$limit` land on **two independent root fields** — `transfers` and `deployments`
— each ordered by `block_number` descending. A page of the merged timeline
cannot be expressed that way, so paging over the mapped result is skewed:

- `{ offset: 0, limit: 20 }` returns up to 20 transfers **plus** up to 20
  deployments, i.e. up to 40 rows before de-duplication. Every row of the true
  first page is in there — a row that belongs to the newest 20 of the merged
  timeline is necessarily among the newest 20 of its own list — so the first
  page is recoverable by slicing, which is what `mergeHistoryPage` does. The
  no-pending path of `Client.getTransactionsHistory` does **not** slice and
  returns the over-sized list as it came back.
- `{ offset: 20, limit: 20 }` skips the first 20 transfers and, separately, the
  first 20 deployments. That is not the same as skipping positions 20-39 of the
  merged timeline: rows are dropped between pages while others repeat across
  pages. The skew grows with every page and with any imbalance between the two
  collections — an account with many transfers and few deployments loses
  transfers permanently.

The query also orders by `block_number` while `mapTransactionHistory` sorts by
`timestamp`; the two orderings are assumed to agree.

Both node API profiles are affected: `NodeApiAdapter.getTransactionHistory` is
not overridden, so `scala` and `rust` issue the same query through the same
`IndexerClient`. The pending-deploys query is a single root field, so its own
`offset` / `limit` does not have this defect; pending rows are deduplicated and
the final page is sliced by `TransactionsHistoryAggregator`.

The intended fix is on the indexer side — one root field returning the merged,
ordered timeline under a single `offset` and `limit` — which is the direction the
new Rust indexer API is taking. Until DevNet serves that API and this query is
rewritten against it, the behaviour above holds for both profiles: `RUST` is
still `EXPERIMENTAL` (see
[NodeApiProfile](DOMAINS.md#nodeapiprofile-srcdomainsnodeapiprofileindexts)) and
shares the query with `SCALA`.

Tracked in
[#178](https://github.com/asi-alliance/asi-chain-wallet-sdk/issues/178). Until it
is fixed, treat anything past the first page as best effort: read the first page
only, or overfetch with a deliberately large `limit` and slice on the caller
side.

### HttpResponseParser (`src/services/HttpResponseParser/index.ts`)

Keeps large chain integers intact across JSON parsing. Installed as the
`transformResponse` of both `BaseHttpClient` and `BaseGraphQLClient`, so it
applies to every node and indexer response.

```ts
HttpResponseParser.parseWithBigIntegersAsStrings(data: unknown): unknown
HttpResponseParser.parseExploratoryDeployResponse(data: unknown): unknown
```

The problem it solves: balances and phlo amounts routinely exceed
`Number.MAX_SAFE_INTEGER`, and `JSON.parse` silently rounds them to the nearest
representable double. By the time SDK code sees the value, the precision is
already gone — `BigInt` conversion afterwards cannot recover it.

Both methods quote integer literals outside the safe integer range before
parsing. Scala and Rust exploratory deploy requests opt into the second method.
It also quotes non-canonical tokens such as `1.0` and `1e2` if JSON parsing
would convert them to a non-negative safe integer. That rule applies to
`ExprInt.data` and `ExprBigInt.data` on direct entries of the top-level
`expr` array. The resulting strings let `AssetsService` reject malformed
balances and leave ordinary fields such as `ExprFloat.data` and
`faultTolerance` subject to standard number parsing.

`JsonTextScanner.replaceNumbersOutsideStrings` scans the response in linear
time, tracking the object and array path and skipping quoted strings, including
escaped characters.

It is deliberately total: a non-string input is returned unchanged, and a parse
failure falls back to the raw data instead of throwing, so a malformed response
surfaces through the normal error path rather than as a transform crash.

---

## Crypto / key primitives

### CryptoService (`src/services/Crypto/index.ts`)

Password-based encryption via WebCrypto.

```ts
CryptoService.generateDataKeySecret(): string
CryptoService.encryptWithPassword(data: string, password: string): Promise<EncryptedData>
CryptoService.decryptWithPassword(payload: EncryptedData, passphrase: string): Promise<string>
CryptoService.decryptSignerData(signerData: EncryptedData, passwordProvider: SecretsProvider): Promise<IHDSecret | IPrivateKeyCredentials>
CryptoService.deriveKey(password: string, salt: Uint8Array): Promise<CryptoKey>
```

`EncryptedData = { data, salt, iv, version }`. Current profile:

- Version `2`
- KDF `PBKDF2`, `100_000` iterations, `SHA-256`
- Cipher `AES-GCM`, 256-bit key
- Salt `16` bytes, IV `12` bytes, auth tag `16` bytes, data key `32` bytes

`decryptWithPassword` checks the envelope before spending any work on it. The
version must match the profile exactly (`UnsupportedEncryptionVersionError`), and
each base64 field is decoded and length-checked (`CorruptedDataError` naming the
field through `CorruptedDataSource`): the salt must be exactly
`SALT_LENGTH`, the IV exactly `IV_LENGTH`, and the ciphertext at least
`AUTH_TAG_LENGTH`, since an AES-GCM payload shorter than its own authentication
tag cannot be a valid one. Only then is the key derived and the payload decrypted.

Without those checks, a truncated or corrupted record reached
`crypto.subtle.decrypt` and failed there, which is indistinguishable from a wrong
password — so damaged storage was reported to the user as a typo. Now a failed
`crypto.subtle.decrypt` on a well-formed envelope has exactly one meaning and
raises `InvalidPasswordError`. A WebCrypto failure during key derivation itself
raises `KeyDerivationError`, which is an environment problem rather than either.

`decryptSignerData` decrypts the stored signer secret and returns either
private-key credentials or an HD secret (with the `rootHDPath` re-parsed into a
`Bip44Path`). The decrypted JSON is validated with `isStoredSecret` before it is
used: a private key must survive `toUint8Array` and fall inside the secp256k1
range, and a seed must be a valid mnemonic with a parseable BIP-44 root path.
Anything else raises `CorruptedDataError`. Previously the parsed object was
trusted on the strength of a `"privateKey" in keyMaterial` check alone.

`generateDataKeySecret` returns 32 random bytes as base64. It is a
high-entropy secret used in place of a password in the same
`encryptWithPassword` / `decryptWithPassword` pair, so records encrypted with a
data key share the exact same envelope and profile as password-encrypted ones.

### WalletsService (`src/services/Wallets/index.ts`)

Address derivation and wallet metadata generation.

```ts
WalletsService.createWallet(privateKey?: Uint8Array, options?: CreateWalletOptions): WalletMeta
WalletsService.createFirstWalletWithMnemonic(mnemonic?: string, index?: number): Promise<WalletMeta>
WalletsService.deriveAddressFromPrivateKey(privateKey: Uint8Array): Address
WalletsService.deriveAddressFromPublicKey(publicKey: Uint8Array): Address
```

`WalletMeta = { address, privateKey, publicKey?, mnemonic? }`. Address derivation:
`keccak256` of the public key → chain prefix → `blake2b` checksum → base58 (always
prefixed `1111`). `createFirstWalletWithMnemonic` throws
`"...Recovery mnemonic is missing or invalid"` for blank/invalid input.

### MnemonicService (`src/services/Mnemonic/index.ts`)

BIP-39 helpers.

```ts
enum MnemonicStrength { TWELVE_WORDS = 128, TWENTY_FOUR_WORDS = 256 }

MnemonicService.generateMnemonic(strength?): string
MnemonicService.generateMnemonicArray(strength?): string[]
MnemonicService.isMnemonicValid(mnemonic: string): boolean
MnemonicService.normalizeMnemonic(mnemonic: string): string
MnemonicService.mnemonicToWordArray(mnemonic: string): string[]
MnemonicService.wordArrayToMnemonic(words: string[]): string
MnemonicService.mnemonicToSeed(mnemonic: string | string[], passphrase?): Promise<Uint8Array>
```

`normalizeMnemonic` trims, lowercases, and collapses runs of whitespace to single
spaces. `Client.createHDWallet` normalizes before validating and before deriving,
so a phrase pasted with stray casing or double spaces produces the same wallet
(and therefore the same fingerprint) as its canonical form, instead of slipping
past duplicate detection.

### KeyFingerprintService (`src/services/KeyFingerprint/index.ts`)

Derives the stable, non-reversible identity of a key pair. Used to detect
duplicate wallets and accounts without decrypting anything.

```ts
KeyFingerprintService.fromPublicKey(publicKey: Uint8Array): string   // sha256(publicKey), hex
KeyFingerprintService.fromPrivateKey(privateKey: Uint8Array): string // public key first, then as above
KeyFingerprintService.fromHDSecret(mnemonic: string, rootHDPath: string | Bip44Path): Promise<string>
KeyFingerprintService.fromSecret(secret: TFingerprintSecret): Promise<string>
KeyFingerprintService.fromMnemonic(mnemonic: string): Promise<string> // legacy formula, TODO(next-major)
```

```ts
type TFingerprintSecret = IPrivateKeyCredentials | IHDSecret | IHDSecretRecord;
```

`fromSecret` is the entry point callers should use: it takes a decrypted secret
and dispatches on its shape (`privateKey` present means private-key, otherwise an
HD secret with a seed and a root path). It exists so the signer fabric and
keyfile import do not each re-implement the same branch, and so both always
produce the same fingerprint for the same secret.

`fromHDSecret` derives the BIP-32 node at the **root HD path**
(`m/44'/coin'/account'/change`, the account index is dropped) and hashes
`publicKey || chainCode`, then zeroizes the seed in a `finally`. Hashing a
derived node rather than the seed means nothing recoverable is stored; including
the root path means one mnemonic used on two root paths gives two different
wallets, while every account of one wallet shares the fingerprint.

`fromMnemonic` is the formula used up to `v2.0.0`: the same hash over the master
node, which ignores the root path. It is kept only so `LegacyFingerprintService`
can recognize signers stored by those versions, and it will be removed in the
next major release.

Compatibility note: `TFingerprintSecret` no longer accepts a bare
`{ seed }` (`ISeedCredentials`). An HD secret must carry its `rootHDPath`, since
the fingerprint now depends on it.

Where each one is used: `Account` computes `fromPublicKey` in its constructor,
and the signer fabric computes `fromSecret` — `fromPrivateKey` for a private-key
signer, `fromHDSecret` for an HD signer. Both values are persisted in plaintext
next to the encrypted secret, because a hash of public material discloses
nothing that the chain does not already show.

### KeyDerivationService (`src/services/KeyDerivation/index.ts`)

BIP-32/BIP-44 derivation over a custom `@noble/secp256k1` ECC adapter
(`eccAdapter.ts`).

```ts
KeyDerivationService.deriveKeyFromMnemonic(mnemonic: string | string[], bip44path: string | Bip44Path): Promise<Uint8Array>
KeyDerivationService.derivePrivateKey(masterNode: BIP32Interface, path: Bip44Path): Uint8Array
KeyDerivationService.mnemonicToSeed(mnemonicWords: string[] | string, passphrase?): Promise<Uint8Array>
KeyDerivationService.seedToMasterNode(seed): BIP32Interface
KeyDerivationService.deriveNextKeyFromMnemonic(mnemonicWords, currentIndex, options?): Promise<Uint8Array>
KeyDerivationService.compareIndexes(first: number | null, second: number | null): number
```

Derived seeds are zeroized after use.

`compareIndexes` is the ordering rule for derivation indexes, kept here because
this is the module that defines what an index means. It sorts present indexes
ascending and places `null` ones last — an imported private-key account has no
index and belongs at the end rather than at position zero. `AccountManager` and
`WalletManager.getPublicWalletsMetadata` both use it, so the in-memory account
order and the metadata a UI lists before opening a wallet agree.

### KeysManager (`src/services/KeysManager/index.ts`)

secp256k1 key utilities.

```ts
KeysManager.generateRandomKey(length?: number): Uint8Array
KeysManager.generateKeyPair(keyLength?: number): KeyPair
KeysManager.getKeyPairFromPrivateKey(privateKey: Uint8Array): KeyPair
KeysManager.getPublicKeyFromPrivateKey(privateKey: Uint8Array): Uint8Array
KeysManager.convertKeyToHex(key: Uint8Array): string
KeysManager.getInitialHDPathFromOptions(options: TCreateHDPathWalletOptions): Promise<Bip44Path>
KeysManager.getPrivateDataFromSeed(seed: Uint8Array, path: Bip44Path): Promise<IHDWalletPrivateKeyDataFromSeed>
```

`KeyPair = { privateKey: Uint8Array; publicKey: Uint8Array }`. Default key length
is `PRIVATE_KEY_LENGTH` (32 bytes).

### SignerService (`src/services/Signer/index.ts`)

Serializes `DeployData` into the protobuf byte layout expected on-chain (used by
`TransactionService`, through `NodeApiAdapter.serializeDeployData`, before
hashing/signing). There are two layouts, one per node contract:

```ts
SignerService.deployDataProtobufSerialize(deployData: DeployData): Uint8Array        // classic: scala
SignerService.deployDataUint256ProtobufSerialize(deployData: DeployData): Uint8Array // uint256: rust
```

| Field | Classic | uint256 |
| --- | --- | --- |
| 2 `term` | string | string |
| 3 `timestamp` | int64 | int64 |
| 7 `phloPrice` | int64 | not written (reserved by the node) |
| 8 `phloLimit` | int64 | int64 |
| 10 `validAfterBlockNumber` | int64 | int64 |
| 11 `shardId` | string | string |
| 15 `phloPrice` | not written | exactly 32 bytes, unsigned big-endian |

The classic layout is unchanged byte for byte (pinned by reference bytes in the
tests), except for a negative `validAfterBlockNumber`, which is now encoded
correctly (see `BinaryWriter` in `DOMAINS.md`); it accepts a numeric string
price and writes it as a number. The uint256 layout first checks the price with
`isUint256` and throws `RangeError` ("Phlo price field must be an unsigned
256-bit integer") for anything that is not a canonical integer in
`0 … MAX_UINT256`, so a value that would not fit 32 bytes is never signed. Its
bytes are pinned by test vectors taken from the Rust node.

Also exports the signing result contracts:

```ts
interface SigningRequest {
    wallet: Wallet;
    data: any;
}
interface SignedResult {
    data: any; // the signed DeployData; TODO(next-major): type it as DeployData
    deployer: string;
    signature: string;
    sigAlgorithm: string;
}
```

`SignedResult.data.phloPrice` is a number on `scala` and a decimal string on
`rust`.
