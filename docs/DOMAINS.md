# Domains Reference

This file documents the current domain modules under `src/domains`.

The SDK is organized around a high-level `Client` facade. `Client` owns a
`WalletManager` and a `ReservationAdapterManager`, and it wires network access
through the singletons `ApiClientManager` (transport) and `ApiServiceRegistry`
(services). Wallets own accounts through an `AccountManager`, and secret material
is never exposed directly — it flows through `SecretsProvider` closures and the
`Signer` boundary.

Two cross-cutting concerns have their own small domains rather than being spread
across the facade: a `SigningSession` per signer holds the decrypted secret under
a fixed auto-lock window, and a `LifecycleGuard` tracks in-flight work so a
logout can invalidate and drain it. `Client` itself is a `ClosableDomain`, and it
publishes state changes through a `ClientEventBus` that callers subscribe to at
any time.

Node access is layered, because two f1r3node implementations (legacy Scala, new
Rust) expose different HTTP contracts:

```
ApiServiceRegistry → services
        ↓
NodeApiProvider → NodeApiAdapter (Scala | Rust)   per-profile request shaping
        ↓
ApiClientManager ── NetworkConfigProvider          client ownership + network registry
        ↓
ValidatorClient · ObserverClient · IndexerClient
        ↓
BaseHttpClient · BaseGraphQLClient
```

The active network's `nodeApiProfile` picks the adapter. Nothing above the adapter
knows which node implementation it is talking to.

Everything is re-exported from the package root (`@config`, `@domains`,
`@services`, `@utils`).

---

## Client (`src/domains/Client/index.ts`)

High-level entry point for the whole SDK. Manages wallet lifecycle, network
selection, balances, transfers with reservations, and optional insensitive
cache storage. Construct it via the async factory.

```ts
Client.create(options: ICreateClientOptions): Promise<Client>
```

```ts
interface ICreateClientOptions {
    networksConfig: TNetworksConfig;
    defaultNetwork?: NetworkName;
    storageOptions?: IStorageFabricOptions;
    eventDispatcher?: IClientEventDispatcher;
    onListenerError?: TClientEventListenerErrorHandler; // (name, error) => void
    flags?: ICreateClientFlags; // { withInsensitiveCacheStorage?: boolean }
    security?: ISessionPolicy; // signing-session policy (see below)
}
```

`create()` initializes storage through `StorageBootstrap`, then `NetworkManager`
(which restores any persisted custom networks into `ApiClientManager`) and
`ApiServiceRegistry`.

The SDK runtime uses one wallet database. Set `storageOptions.browserStorageName`
or `storageOptions.nodeStorageDir` on first initialization. Later calls without
a location reuse that database, including after `close()`. Trying to initialize
the same runtime with another location raises `StorageOperationError`. The
standalone [backup operations](SERVICES.md#persisted-storage-backups) can target
other databases explicitly.

`StorageBootstrap` is what makes storage version-aware: it opens the schema
metadata table, **refuses to touch anything** if the persisted schema is newer
than this build understands or if a previous migration was interrupted, and only
then initializes `StorageManager` (plus `InsensitiveCacheStorageManager` when the
flag is set) and runs any pending migrations. A `Client.create` that rejects with
a `StorageSchemaError` therefore tells the caller whether the data on disk is
still intact — see
[CustomError](#customerror-srcdomainscustomerrorindexts) and
[StorageMigrationRunner](SERVICES.md#storagemigrationrunner-srcservicesstoragemigrationrunner).

Signing-session policy (optional): the client can hold a wallet unlocked in
memory so repeated signatures don't re-prompt for the password. See the
_Signing sessions_ note below.

```ts
interface ISessionPolicy {
    autoLockMs?: number; // default DEFAULT_AUTO_LOCK_MS (15 min)
    requirePassword?: RequirePassword;
}

// RequirePassword: "once-per-session" (default) | "every-signature"
```

With `requirePassword: "once-per-session"`, unlocking (or the first
password-carrying transfer/deploy) starts a fixed-duration session; subsequent
operations reuse the in-memory secret until it auto-locks. With
`"every-signature"`, no session is held and every signature requires the
password again.

A non-positive `autoLockMs` (`0` or negative) cannot describe a session, so the
client switches to `"every-signature"` regardless of `requirePassword`: no
session is ever held and `unlockWallet` throws. Earlier releases accepted such a
value and kept the session alive forever. The value is not rejected yet, to keep
existing configurations starting; the next major release will validate the
policy in `Client.create` and throw instead (marked `TODO(next-major)`).

Wallet & account lifecycle:

```ts
generateMnemonic(strength?: MnemonicStrength): string
generatePrivateKey(): Uint8Array

createHDWallet(payload: ICreateHDWalletPayload, password: string): Promise<Wallet>
createPrivateKeyWallet(payload: ICreatePrivateKeyWalletPayload, password: string): Promise<Wallet>

openWallet(signerId: string, password: string): Promise<Wallet> // load a stored wallet into memory
closeWallet(walletId: string): void                             // drop it from memory, keep it in storage
closeAllWallets(): void                                         // close every open wallet at once
isWalletOpen(walletId: string): boolean
removeWallet(walletId: string): Promise<Wallet>                 // delete it from storage for good

importWalletKeyfile(source: unknown, password: string, options?): Promise<Wallet> // see keyfiles below
importKeyfileAccounts(source: unknown, password: string, options?): Promise<IKeyfileAccountsImportResult>

deriveAccount(walletId: string, accountName: string, password: string): Promise<ICreatedAccountData>
getHiddenAccounts(walletId: string): Account[]
hideAccount(walletId: string, accountId: string): Promise<Account>
unhideAccount(walletId: string, accountId: string): Promise<Account>
removeAccount(walletId: string, accountId: string): Promise<Account> // @deprecated, use hideAccount
renameAccount(walletId: string, accountId: string, name: string): Promise<void>

getWalletManager(): WalletManager
getInsensitiveAccountsData(): Promise<IInsensitiveCacheRecord[]> // requires withInsensitiveCacheStorage flag
```

### No active account

There is no active-account state, and `Client.setActiveAccount` no longer exists.
Every account-scoped call names its target explicitly as `walletId` +
`accountId`, and the wallet resolves it per call through `Wallet.getAccount`,
which throws `UnknownAccountError` (`404`) for a hidden or missing account.
Previously `transfer` and `deploy` mutated the wallet's active account as
a side effect of being called, so two concurrent operations on one wallet could
sign for the wrong account; nothing is mutated now, so concurrent calls on
different accounts of the same wallet stay independent.

Integrators that tracked a "currently selected account" through the SDK keep that
selection in their own state and pass the id into each call.

### Open vs unlocked

These are two independent states, and the API keeps them apart.

**Open** is about presence: the wallet, its accounts, and its reservation adapter
are materialized in memory and addressable by `walletId`. `openWallet` reads the
stored signer, decrypts it with the password, and publishes the wallet;
`closeWallet` and `closeAllWallets` drop it again without touching storage;
`removeWallet` deletes it permanently. Only `removeWallet` destroys data.

**Unlocked** is about signing: an in-memory signing session holds the decrypted
secret, so transfers and deploys do not re-prompt for the password.

`openWallet` needs the password either way (it has to decrypt the signer) and,
when the policy holds sessions, opens the wallet already unlocked. A wallet can
then be locked and unlocked any number of times while staying open, and closing
a wallet always locks it first.

Opening the same signer twice throws: `openWallet` rejects a signer that is
already open, and `WalletManager` serializes concurrent `open` calls for one
signer through `WalletActionInProgressError` (status `409`). The "already open"
check runs inside the guarded publication, right before the wallet is loaded, so
an `openWallet` that was waiting on storage still sees a twin that finished
opening in the meantime.

Opening also waits for the wallet's own deploy submissions. If a `transfer` or
`deploy` of the same signer is still in flight (for example the wallet was closed
and reopened while the node had not answered yet), `openWallet` waits for it to
settle before it restores reservations, so it never restores a reservation that
the submission is about to roll back. The wait is bounded by
`SUBMISSION_SETTLE_TIMEOUT_MS` (request timeout plus drain timeout, 40 s by
default); a submission still running after that makes `openWallet` throw
`WalletActionInProgressError` with the action `SUBMIT_DEPLOY`.

Reopening waits for account writes to the same signer to settle before it loads
the wallet. This covers derivation, account removal, rename, visibility changes,
and keyfile account imports. A failed write leaves the reopened wallet reading
the persisted data. Account writes to a different signer do not delay opening.

Signing sessions:

```ts
isWalletUnlocked(walletId: string): boolean // true while an in-memory session is active
unlockWallet(walletId: string, password: string): Promise<void> // (re)start the session of an open wallet
lockWallet(walletId: string): void          // clears the session + zeroizes the secret, fires walletLocked
```

`unlockWallet` addresses an **open wallet by `walletId`**, not a stored signer by
`signerId` — use `openWallet` for the latter. It decrypts the signer secret and
keeps it in memory until it auto-locks after `autoLockMs`. Under
`requirePassword: "every-signature"` no session is ever held, so `unlockWallet`
throws instead of pretending to start one.

The session is **fixed-duration**: activity does not extend it. When a session
expires, signing without a password throws a `WalletLockedError` (HTTP-style
status `403`) so callers can distinguish an expired session from a server error
and re-prompt for the password.

Locking, closing, or clearing persistence while an unlock is still decrypting
cancels that unlock: the resolved secret is zeroized instead of being installed,
and the caller gets a `WalletOperationCancelledError` (status `409`). The same
guard covers wallet publication — a `createHDWallet`, `createPrivateKeyWallet`,
or `openWallet` that finishes after a logout discards the wallet it just built
rather than leaking it into the post-logout state. See
[SigningSession](#signingsession-srcdomainssigningsessionindexts) and
[LifecycleGuard](#lifecycleguard-srcdomainslifecycleguardindexts).

Publication is also rolled back when the wallet's setup fails. After
`openWallet`, `createHDWallet`, `createPrivateKeyWallet`, or `importWalletKeyfile`
has loaded the wallet, the client restores its reservations (and, for
`openWallet`, holds its signing session first); if that setup throws, the wallet
is locked and dropped from the client again and no `walletsChanged` is emitted.

The rollback is runtime-only, so what to do next depends on the call:

- `openWallet` changed nothing in storage and can simply be retried.
- `createHDWallet`, `createPrivateKeyWallet`, and `importWalletKeyfile` had
  already stored the wallet when the setup failed. Repeating the same call fails
  with `DuplicateWalletError`; instead, open the stored wallet with
  `openWallet(signerId, password)` (`DuplicateWalletError.existingSignerId` and
  `WalletManager.getPublicWalletsMetadata()` both give the `signerId`).

Duplicate protection is enforced at creation time, not at the UI layer:
`createHDWallet` and `createPrivateKeyWallet` reject a secret that is already
stored with `DuplicateWalletError`, and a key that already belongs to a stored
account with `DuplicateAccountError` (both status `409`, both carrying the ids of
the existing owner). Matching is done on a non-reversible key fingerprint, so it
works while every wallet is locked. `createPrivateKeyWallet` additionally
validates the raw key against the secp256k1 range before doing any work.

An HD wallet is identified by its mnemonic **and** its root HD path
(`m/44'/coin'/account'/change`), not by the mnemonic alone: the same mnemonic on
another root path derives different keys and is a different wallet. Signers
stored by `v2.0.0` and earlier carry the older, mnemonic-only fingerprint
(the _legacy_ fingerprint). They are still recognized — the uniqueness check
falls back to the legacy formula and confirms the root path through the stored
account with the lowest index — and `openWallet` rewrites a legacy fingerprint
in the new format the first time the wallet is opened, then emits
`walletFingerprintUpgraded` once. See
[KeyFingerprintService](SERVICES.md#keyfingerprintservice-srcserviceskeyfingerprintindexts)
and [LegacyFingerprintService](SERVICES.md#legacyfingerprintservice-srcserviceslegacyfingerprintindexts).

Network (runtime registry — see `NetworkManager` / `ApiClientManager`):

```ts
getNetworks(): INetworkRecord[]
getNetworksState(): INetworksState                         // { networks, selectedNetwork } in one read
getNetwork(id: NetworkId): INetworkRecord
getCurrentNetwork(): INetworkRecord
getCurrentNetworkId(): NetworkId
setNetwork(networkId: NetworkId): void                     // switch active network by id, fires networksChanged

addNetwork(name: NetworkName, config: INetworkConfig): Promise<INetworkRecord> // custom network
updateNetwork(id: NetworkId, update: INetworkUpdate): Promise<void>            // custom only
removeNetwork(id: NetworkId): Promise<void>                                    // @deprecated
removeNetworkWithResult(id: NetworkId): Promise<INetworkRecord>                // custom only

isNetworkBusy(networkId?: NetworkId): boolean              // defaults to the active network
hasNetworkReservations(networkId?: NetworkId): boolean    // any open wallet still holds funds there
```

`isNetworkBusy` and `hasNetworkReservations` answer different questions:
the first is about an operation running right now, the second about funds still
locked by pending reservations on that network. A UI that warns before removing
a network reads the second one.

Built-in networks (those provided to `Client.create`) are marked
`isDefault: true` and are immutable. Custom networks are addressed by a
generated `id` and persisted so they survive a reload. Use
`removeNetworkWithResult` to receive the deleted record. If the removed network
was selected, the `networksChanged` event carries the new selection.

A network with an operation in flight cannot be switched, updated, or removed:
`setNetwork`, `updateNetwork`, and `removeNetwork` throw `NetworkBusyError`
(status `409`) until it goes idle. `isNetworkBusy` and the `onNetworkBusyChanged`
event let a UI disable those controls instead of catching the error. Removing a
network also drops that network's reservations from memory and storage.
`updateNetwork` drops the reservations of open wallets on that network only when
the **connection** changes (an endpoint URL or `nodeApiProfile`,
`isNetworkConnectionChanged`). A change of `nativeTokenDecimals` alone keeps
them: each reservation stores the precision it was created with, so its atomic
amounts still describe the deploy that was sent.

`updateNetwork` and `removeNetwork` take that one step further: both run inside
`ReservationAdapterManager.runExclusiveNetworkAction`, which takes an **exclusive
scope** over the network for the whole operation. A per-account reservation
action holds a _shared_ scope over the same network, so the two cannot interleave:
a network wipe cannot start while a reservation is being written, and a
reservation cannot be added to a network whose reservations are being cleared.
The loser gets `ReservationActionInProgressError`. `removeNetworkReservations` is
itself decorated with `@EnsureExclusiveNetwork` and throws if it is ever reached
outside that scope, so the invariant cannot be bypassed by a new call site. The
same scope also stops network operations: a `transfer`, `deploy`, or
`signDeploy` on a network that is being updated or removed is rejected with
`ReservationActionInProgressError` (action `NETWORK_CLEANUP`) instead of running
against a configuration that is about to change.

Network writes are transactional and serialized:

- **Storage first.** `addNetwork`, `updateNetwork`, and `removeNetwork` write to
  storage before they touch the in-memory registry. A failed write leaves the
  networks, the selection, and the listeners exactly as they were.
- **One write at a time.** All three go through one write queue, so concurrent
  calls cannot both pass the duplicate check: two adds with one name, or two
  renames to one name, store a single record and the second call is rejected.
- **Busy is checked first.** `updateNetwork` and `removeNetwork` check that the
  network is idle **before** queueing, so a busy network is refused with
  `NetworkBusyError` at once instead of after the queued writes ahead of it.

Every change of the network list or the selection — add, update, remove,
`setNetwork` — emits `networksChanged` with the full `INetworksState`
(`{ networks, selectedNetwork }`). A UI can render the list and the selector from
that one event instead of re-reading after each call. `networkChanged` (the
selection only) is still emitted but deprecated in favour of `networksChanged`.

Balances, reservations & transfers:

```ts
getAccount(walletId: string, accountId: string): Account // open wallet + known account, or it throws
getBalance(address: Address, options?: IReadOptions): Promise<bigint>
getAvailableBalance(walletId: string, accountId: string, options?: IReadOptions): Promise<bigint>
getReservations(walletId: string): Promise<ITransactionReservation[]>
getTransactionsHistory(walletId: string, accountId: string, options?: ITransactionsHistoryOptions): Promise<Transaction[]>
transfer(request: ITransferRequest, password?: string): Promise<IReservedOperationResult>
```

`password` is optional: when a session is active it is omitted; when it is
supplied and the policy holds sessions, the transfer (re-)establishes the
session before signing.

Balances and amounts are atomic `bigint` values in the precision of the current
network (`getCurrentNetwork().config.nativeTokenDecimals`): 1 ASI is `10^8`
atomic units on an 8-decimal network and `10^18` on an 18-decimal one. Convert
with the amount helpers below (`toExactAtomicAmount`, `toDisplayAmount`), never
with a fixed number of decimals. A balance is read exactly: the node may return it as a
number or a decimal string (`ExprInt` / `ExprBigInt`), and a value outside
`0 … MAX_UINT256` is refused with `BalanceUnavailableError`.

`transfer` signs with the default phlo (`DEFAULT_PHLO_LIMIT`, or the node
maximum phlo limit when it is lower, and the minimum phlo price of the current
network, see [NetworkSession](#networksession-srcdomainsnetworksessionindexts))
and reserves `amount` plus the **transfer gas reserve** of
the current network: `GasFee.MAX` on `scala`, the signed budget
`phloLimit * phloPrice` on `rust`. `getTransferGasReserve()` returns that value,
so a UI computing "Max" or a confirmation total uses the same number the SDK
reserves. It is synchronous and uses the minimum phlo price already read for the
network (`DEFAULT_PHLO_PRICE` before the first read), so await
`getMinPhloPrice()` once after a network is selected before showing it. On `rust` an amount above `MAX_INT64` is sent as a Rholang BigInt
literal; an amount above `MAX_UINT256` is rejected.

`getTransactionsHistory` is the only history entry point that knows about
pending transactions: it merges the indexed history of the account with the
pending transactions for the current network, dedupes by deploy id (the indexed
row wins once confirmed), and sorts newest first. The lower-level bricks stay
unaware of reservations — `Account.getTransactionsHistory` and
`AccountDataService.getTransactionHistory` return indexed transactions only.

The pending side has two halves, and they do not come from the same adapter.
**Outgoing** rows come from this wallet's own reservation adapter. **Incoming**
rows come from the reservation adapters of _every_ open wallet: a reservation
whose recipient is this account's address is a transfer that another local wallet
has already submitted and this account is about to receive, so it is surfaced
here as a pending `receive` before the indexer knows about it.
`ReservationAdapterManager.getPendingTransactions` assembles both halves.

A reservation is stored once, from the sender's side, and the `type` of the
pending row is decided per reader: `TransactionReservationFabric.toPendingTransaction`
compares the reservation's `from` with the address of the account reading it and
yields `send` or `receive` accordingly. A self-transfer (`from` equal to `to`) is
filtered out of the incoming half so it does not appear twice in one list.

```ts
type THistorySource = "pending" | "executed";

interface ITransactionsHistoryOptions {
    sources?: THistorySource[]; // defaults to ["pending", "executed"]
    pagination?: Pagination;
}
```

`sources` narrows the merge to one side: `["pending"]` reads the reservation
adapter only and never touches the indexer, `["executed"]` ignores pending rows.

`pagination` covers the merged history, not the indexed part alone. Pending and
executed rows are interleaved by `timestamp`, so the page cannot be split
between the two sources; instead
`TransactionsHistoryAggregator.createHistoryWindow` widens the indexer request
by the number of pending rows, and `mergeHistoryPage` cuts the requested page
out of the merged result. Without a reservation adapter, or with no pending rows
for the current network, the pagination goes to the indexer untouched.

**Known limitation**
([#178](https://github.com/asi-alliance/asi-chain-wallet-sdk/issues/178)): only
the first page is trustworthy. The indexer query behind the executed side applies
the caller's `offset` and `limit` to its `transfers` and `deployments` root
fields separately, so from the second page on rows are dropped between pages
while others repeat, and with no pending rows for the network the returned page
can also be larger than `limit` (up to twice it, since nothing slices that path).
This is independent of the node API profile, and the fix is expected on the
indexer side, together with the new Rust indexer API. Details, the migration
note, and the recommended workaround:
[GraphqlParser](SERVICES.md#known-limitation-offset-and-limit-are-applied-twice).

### Pending → executed is eventually consistent

The two sides of the merge come from different backends. A reservation is
released when `DeployStatusPoller` sees the deploy confirmed **on the node**,
while the executed side is served by the **indexer**, which ingests the block
afterwards. There is no shared cursor between node status and indexer ingestion,
so the client cannot detect or close that lag.

For the width of that window the same transaction may therefore be:

- in **neither** list — the reservation is already released, the indexed row has
  not arrived yet;
- in **both** lists — the indexer is ahead of the poller and the reservation is
  still alive.

`mergeHistoryPage` dedupes pending rows against the executed rows **of the same
page** (a pending transaction id equals its deploy id), so a duplicate is
invisible whenever both twins fall into one page. When they land on different
pages the pending twin is not filtered out. Transient cross-page duplicates and
the brief gap are accepted behaviour for now; the next reload after the indexer
catches up settles the list.

Deploys of arbitrary Rholang:

```ts
deploy(request: IDeployRequest, password?: string): Promise<IReservedOperationResult> // same session rules as transfer
signDeploy(request: ISignDeployRequest, password?: string): Promise<SignedResult>     // signs only, submits nothing
exploreDeploy(rholang: string, options?: IReadOptions): Promise<unknown>
watchDeploy(deployId: string, callbacks?: IDeployWatchCallbacks, options?: IClientDeployWatchOptions): IDeployWatchHandle
getReadRateLimiter(): ReadRateLimiter
```

`watchDeploy` watches the selected network at the time of the call. Pass
`options.networkId` to watch a specific configured network regardless of the
current selection. On Rust it shares the active monitor with reservations and
other watches for the same deploy, network, and connection. Cancelling a handle
or closing its client detaches that client's subscription. See
[DeployStatusPoller](SERVICES.md#deploystatuspoller-srcservicesdeploystatuspollerindexts)
for callback, timeout, and polling options.

`transfer` and `deploy` both go through the wallet's reservation adapter, so both
lock funds (`phloLimit * phloPrice` for a deploy, computed in `bigint`) and both
return an
`IReservedOperationResult` — the `deployId` plus a `subscribe` that attaches
deploy-watch callbacks to that reservation. Both also run inside
`ApiClientManager.runNetworkOperation`, which marks the network busy for the
duration and reports it through `onNetworkBusyChanged`.

An ordinary `deploy` acquires storage access before marking the network busy.
If the network session changes while it waits for storage, the call fails
before signing.

The reservation is written to storage **before** the deploy is submitted, and the
`deployId` is the local deploy signature, known before the node answers. A crash
or a reload while the request is in flight therefore cannot lose the lock on the
funds. What happens next depends on how the submission ends:

| Submission outcome | Reservation | Error |
| --- | --- | --- |
| Accepted: the node acknowledged the same deploy id, or answered HTTP `409` `duplicate_deploy` | kept live, funds held until confirmation, a verdict or expiry | — |
| Refusal recognized by the node's error code (admission, queue or deploy refusal, including HTTP `503` `validator_not_bonded`) | removed from memory and storage, funds released | a `DeployRefusalError` subclass (see [CustomError](#customerror-srcdomainscustomerrorindexts)) |
| Any other refusal (HTTP `4xx`) | removed from memory and storage, funds released | `DeploySubmissionRejectedError` (`400`, code `DEPLOY_SUBMISSION_REJECTED`, `reason` is the node's `message` when the body has one) |
| Outcome unknown (dropped connection, timeout, unrecognized server error, acknowledgement without the expected deploy id) | kept, funds held | `DeploySubmissionUnknownError` (`502`, code `API_REQUEST_FAILED`, `deployId`) |
| Wallet closed or removed before the deploy left | removed from storage, nothing is sent | `DomainClosedError` (`410`) |

Only an explicit refusal releases the funds at submission. A deploy whose outcome
is unknown may still land on chain, so its reservation stays and is settled by
the deploy watcher (confirmation or a `Rejected`, `Expired` or `Failed` verdict)
or by expiry. The SDK does not resend a refused deploy: when the error is
`retryable`, the caller repeats the operation after `retryAfterMs`, which signs
a new deploy. `DeploySubmissionRejectedError` and `DeploySubmissionUnknownError`
both extend `ApiRequestError`, so code that already handled `ApiRequestError`
keeps working.

`signDeploy` stops one step earlier: it builds the `DeployData`, signs it, and
returns the signed envelope for the caller to submit. Nothing is sent to the
node and **no reservation is created**, so an integration that submits the deploy
itself pairs it with
[`addTransactionReservation`](#external-reservations) to lock the funds locally.

```ts
type PhloPrice = number | string | bigint;

interface IDeployRequest {
    walletId: string;
    accountId: string;
    term: string;
    phloLimit?: number;     // defaults to DEFAULT_PHLO_LIMIT
    phloPrice?: PhloPrice;  // defaults to the node minimum phlo price
    shardId?: string;       // optional, otherwise use the selected network's signing shard
}

interface ISignDeployRequest {
    walletId: string;
    accountId: string;
    term: string;
    phloLimit?: number;     // defaults to DEFAULT_PHLO_LIMIT
    phloPrice?: PhloPrice;  // defaults to the node minimum phlo price
    shardId?: string;       // optional, otherwise use the selected network's signing shard
}

interface SignedResult {
    data: any; // the signed DeployData; TODO(next-major): type it as DeployData
    deployer: string;
    signature: string;
    sigAlgorithm: string;
}
```

Both requests carry the full phlo settings and `shardId`. The signing shard
comes from the validator status, with an explicit request or network setting
available when the validator omits it. An explicit value must agree with the
network setting and the validator's reported shard when present. `phloPrice` accepts a
number, a decimal string or a `bigint`, so a price above
`Number.MAX_SAFE_INTEGER` can be passed exactly. Its upper bound depends on the
node API profile of the current network: `Number.MAX_SAFE_INTEGER` on `scala`,
`MAX_UINT256` on `rust`, and `phloLimit * phloPrice` must not exceed
`MAX_UINT256`. Its lower bound is the minimum phlo price of the current
network's node (`NetworkSession.getMinPhloPrice()`, `1` when the node does not
report one); an omitted price defaults to that minimum. `phloLimit` is a
positive safe integer and must not be greater than the maximum phlo limit of
the current network's node (`NetworkSession.getMaxPhloLimit()`, not checked when
the node does not report one; the error names both values, "Phlo limit N must
not be greater than the node maximum M"); an omitted limit is
`DEFAULT_PHLO_LIMIT`, or that maximum when it is lower. In the signed
`DeployData` the price is a number on `scala` and a
decimal string on `rust`, as each node expects; read it with
`BigInt(data.phloPrice)`.

`validAfterBlockNumber` and `timestamp` are filled in by the SDK from the
current chain head, which is why the call needs the network and is wrapped in
`runNetworkOperation`. The payload is validated at the signing boundary by
`validateDeployPayload` — a blank `term`, a `phloLimit` outside the positive
safe-integer range, a `phloPrice` below `1`, below the node minimum or above the
profile bound, or a blank
`shardId` are rejected before anything is signed, and an overflowing phlo charge
is rejected before the chain head is read. Session rules are the same as for
`transfer`.

A `SignedResult` is bound to the profile it was signed for (see
[NodeApiAdapter](#nodeapiadapter-srcdomainsnodeapiadapterindexts-nodeapiadapterscala-nodeapiadapterrust)):
the `rust` profile signs the price as a 32-byte uint256 field, `scala` as an
int64 field. A deploy signed for one profile does not verify on the other, and a
`rust` deploy signed by an earlier SDK version (price in the int64 field) is
refused by a Rust node with the #881 API; sign it again.

### Validator operations

```ts
type IWithdrawValidatorRequest = Omit<IDeployRequest, "term">;
interface IBondValidatorRequest extends IWithdrawValidatorRequest {
    stake: bigint;
}
type TPosResult =
    | { readonly success: true }
    | { readonly success: false; readonly reason?: string };
interface IValidatorOperationResult extends IReservedOperationResult {
    getPosResult(): Promise<TPosResult>;
}

bondValidator(request: IBondValidatorRequest, password?: string): Promise<IValidatorOperationResult>
withdrawValidator(request: IWithdrawValidatorRequest, password?: string): Promise<IValidatorOperationResult>
```

These methods require `NodeApiProfile.RUST`. The selected account signs the
deploy and identifies the validator through `deployerId`. The SDK builds the
term internally. Withdrawal takes no amount. Supply the bond stake in atomic
units as a positive uint256 `bigint`. The contract enforces network stake bounds.
Both calls accept the same `shardId`, `phloPrice` and explicit `phloLimit` as
`deploy`. An omitted limit uses `DEFAULT_POS_PHLO_LIMIT` (10,000,000) or the
node maximum if lower. This is a budget. Actual consumption can vary.

| Operation | Pending amount in atomic units | Fee shown in pending history |
| --- | --- | --- |
| `bondValidator` | stake + maximum phlo charge | maximum phlo charge in display units |
| `withdrawValidator` | maximum phlo charge | maximum phlo charge in display units |
| `deploy` | maximum phlo charge | maximum phlo charge in display units |

The maximum charge is the signed `phloLimit * phloPrice`. The sum must fit
uint256 and the account's available balance. The package also exports
`createRustBondDeploy(stake)` and `createRustWithdrawDeploy()` for building
Rholang strings. **Passing a bond term to ordinary `client.deploy` reserves only
the fee budget.** Use `bondValidator` to reserve the stake as well.

The signing network stays busy from the start of the call until submission
settles, including while the SDK waits for storage access. The submission
outcomes above apply to both calls.

Use the returned operation's `subscribe` to follow deploy progress.
`onConfirmed` reports observer finalization and triggers the usual release,
even if execution or the PoS read fails.
`getPosResult()` waits on the same monitor, including when called after
confirmation or without a subscriber. It reads the deploy channel at the
finalized block's post-state on the original observer, even after a network
switch. Concurrent calls share one read and completed verdicts are cached.

The observer can return a single boolean `true` in the result tuple or a
two-element tuple `(true, _)`. The SDK accepts an empty object, an `ExprString`
or an integer (`ExprInt` or `ExprBigInt`) in the second position. A string is
a rejection reason only when the verdict is `false`. Multiple channel entries,
a second verdict or an invalid payload cause `PosResultUnavailableError`.
The SDK leaves the result uncached so the caller can retry the read.

Deploy finalization can precede finalization of the reported block. The SDK
requires the channel response to include the requested `block.blockHash`.
If either response marks the block as unfinalized, the hash is missing or
different, or execution metadata is malformed, `getPosResult()` rejects with
`PosResultUnavailableError`. The next call checks the deploy again on the
original observer before reading the channel. The same retry rule applies
when the channel read returns HTTP 404 (missing block) or 410 (pruned state).

| Outcome | `getPosResult()` |
| --- | --- |
| Node reports rejected, expired or failed | Rejects with `DeployVerdictError` |
| Observation times out | Rejects with `DeployTimeoutError`. The reservation keeps its normal expiry |
| Finalized deploy reports `errored` or a nonempty `systemDeployError` | Rejects with `DeployExecutionError` |
| PoS accepted | Resolves to `{ success: true }`. Activation or withdrawal payout may still be pending |
| PoS refused | Resolves to `{ success: false, reason? }` with the contract's message when present |
| Missing, conflicting or unreadable result | Rejects with `PosResultUnavailableError` carrying `deployId`. Retry only the read, respecting `retryAtMs` on HTTP 429 |

Unsubscribing a callback leaves the promise active. Removing a pending
reservation cancels its wait. Closing the wallet or client ends pending waits
and aborts active result reads. Reopening the wallet restores encrypted pending
reservations and resumes monitoring. The operation object and cached verdict
exist only in memory. The SDK never automatically resubmits a deploy.

### External reservations

`transfer` and `deploy` create a reservation as a side effect of submitting their
own deploy. Some integrations submit the deploy themselves — a hardware signer, a
relayer, a second application sharing the same vault — and still need the funds
locked locally so the available balance and the pending history stay correct. For
those, reservations are a first-class, writable resource:

```ts
addTransactionReservation(request: TTransactionReservationRequest, password?: string): Promise<ITransactionReservation>
updateTransactionReservation(reservationId: string, request: TTransactionReservationRequest, password?: string): Promise<ITransactionReservation>
removeTransactionReservation(walletId: string, reservationId: string): Promise<ITransactionReservation>
```

```ts
type TTransactionReservationRequest = {
    walletId: string;
    accountId: string;
} & TTransactionReservationMeta;

interface IReservationMeta {
    deployId: string;   // the deploy this reservation stands for
    pendingAmount: bigint; // total funds to lock, atomic units
    gasCost: bigint;
}

interface ITransferReservationMeta extends IReservationMeta {
    kind: "transfer";
    to: Address;
    amount: bigint;
}

interface IDeployReservationMeta extends IReservationMeta {
    kind: "deploy";
    term?: string;
}

type TTransactionReservationMeta =
    | ITransferReservationMeta
    | IDeployReservationMeta;
```

`TTransactionReservationMeta` and its two members are re-exported through
`Client`, so a caller builds the request from the package root without importing
a fabric path. `IReservationMeta` is shown here only as the shared base; it is
not exported on its own.

These are not raw writes. Every call validates the payload at the boundary
(`validateReservationPayload`) before anything is persisted:

- `deployId` must be non-empty, and unique among the live reservations of the
  same network — one deploy cannot be reserved twice;
- `pendingAmount` must be greater than zero, and must still fit the account's
  remote balance minus everything already reserved on that network;
- `gasCost` must be non-negative and must not exceed `pendingAmount`;
- for a `transfer`, `to` must be a valid, canonical, checksummed address,
  `amount` must be positive, and `amount + gasCost` must fit inside
  `pendingAmount` — a reservation that does not cover its own transfer plus gas
  is rejected rather than silently under-locking the balance.

A reservation that consumes the entire available balance is allowed: the balance
check is `remote - reserved >= 0`, not `> 0`, so an account can reserve down to
exactly zero.

`updateTransactionReservation` keeps the reservation's `id` and re-checks the
balance against the **delta** between the new and the old `pendingAmount`, so
shrinking a reservation never fails on funds. It refuses to move a reservation to
another account or another network; those are a remove plus an add. While an
update or a remove runs, the reservation's deploy watcher and expiration timer
are suspended and re-armed afterwards, so a confirmation arriving mid-update
cannot delete a record that is being rewritten.

`removeTransactionReservation` resolves the reservation's own `networkId` first
and marks _that_ network busy, not the currently selected one — a reservation can
be dropped while the UI is looking at a different network.

All three, plus `transfer` and `deploy`, run under
[ReservationOperationGuardService](SERVICES.md#reservationoperationguardservice-srcservicesreservationoperationguardindexts),
which rejects a concurrent second action on the same account, deploy, or
reservation with `ReservationActionInProgressError` (`409`).

### Keyfile export & import

```ts
getExportedAccountData(walletId: string, accountId: string): IAccountKeyfile
exportWalletKeyfile(walletId: string, password: string): Promise<IWalletKeyfile>

previewWalletKeyfileImport(source: unknown, password: string): Promise<IKeyfileImportPreview>
importWalletKeyfile(source: unknown, password: string, options?: IImportWalletKeyfileOptions): Promise<Wallet>
importKeyfileAccounts(source: unknown, password: string, options?: IImportWalletKeyfileOptions): Promise<IKeyfileAccountsImportResult>
```

There are **two keyfile kinds**, tagged by the envelope's `type`
(`KeyfileTypes`), and they are not interchangeable:

| Kind | `type` | Produced by | Contains | Restores a wallet? |
| --- | --- | --- | --- | --- |
| Account keyfile | `asi-account-keyfile` | `getExportedAccountData` | name, address, index | no, it is a public descriptor |
| Wallet keyfile | `asi-wallet-keyfile` | `exportWalletKeyfile` | wallet type, encrypted secret, encrypted account list | yes |

`getExportedAccountData` is a **non-secret descriptor** of one account and needs
no password. It carries no key material at all, so it can be shared freely; it
exists to describe an address, not to restore it.

`exportWalletKeyfile` is the one that can restore a wallet. It verifies the
password against the stored signer first (`InvalidKeyfilePasswordError` on a
mismatch), then emits the signer's already-encrypted secret together with the
account list encrypted under the same password. The plaintext secret is never
materialized during export, and the account names and indexes are encrypted too,
so a stolen keyfile leaks neither keys nor the shape of the wallet.

Export and account mutations on the same signer are mutually exclusive.
An overlapping operation can fail with `WalletActionInProgressError`.
The client also reads the persisted HD derivation counter so the exported
counter reflects indexes reserved since that wallet instance was opened.

Both export methods return **objects**, not strings. Serializing is the caller's
choice (`ExportKeyfileService.toJSON` is available for the SDK's own 2-space JSON
formatting). Import accepts either: `source` may be the parsed object or the raw
JSON string.

```ts
interface IKeyfileEnvelope { version: number; type: string; timestamp: string }

interface IAccountKeyfile extends IKeyfileEnvelope {
    account: { name: string; address: string; index: number | null };
}

interface IWalletKeyfile extends IKeyfileEnvelope {
    walletType: WalletTypes;
    encryptedPrivateData: EncryptedData;
    encryptedAccounts: EncryptedData;
}

interface IImportWalletKeyfileOptions {
    accountIndexes?: number[]; // omit for every account in the keyfile
}
```

### Importing a wallet keyfile

The same keyfile can land in two different situations, so import is split into
two methods and a preview that tells the caller which one applies.

```ts
interface IKeyfileImportPreview {
    walletType: WalletTypes;
    existingSignerId: string | null;   // the keyfile secret is already stored
    isExistingWalletOpen: boolean;     // ...and that wallet is currently open
    accounts: IKeyfileImportAccountPreview[];
}

interface IKeyfileImportAccountPreview {
    name: string;
    index: number | null;
    address: Address;
    status: KeyfileImportAccountStatus; // "new" | "already-imported"
    existingAccountId: string | null;
    hidden?: boolean;
}
```

`previewWalletKeyfileImport` decrypts the keyfile, derives every account it
declares, and reports per account whether that key is already stored. Nothing is
written. It is what lets a UI show "3 new accounts, 2 already imported" and offer
a selection before committing.

HD wallet keyfiles preserve hidden accounts and the next derivation index in
the encrypted account payload. The preview marks hidden accounts, and importing
selected hidden entries preserves their visibility. Older keyfiles without a
visibility flag import those accounts as visible. A new HD wallet import must
include a visible account.

The derivation counter is restored even when only some accounts are selected.
For legacy HD keyfiles without a counter, the SDK derives it from the full
declared account list and the root path. If the legacy keyfile omits the root
account, derivation resumes above the root index.

- **The secret is unknown** (`existingSignerId === null`): call
  `importWalletKeyfile`. It creates a new wallet from the keyfile secret with the
  selected accounts, publishes it, and returns it. If the secret turns out to be
  stored after all, it throws `DuplicateWalletError`.
- **The secret is already stored** (`existingSignerId !== null`): call
  `importKeyfileAccounts`. It adds the selected accounts to the wallet that
  already owns that secret instead of creating a second copy of it, and returns
  `{ signerId, importedAccountIds }`. If the secret belongs to no stored wallet,
  it throws `KeyfileWalletNotFoundError`.

Private-key keyfiles never take the second path: a private-key wallet holds
exactly one account, so a keyfile whose secret is already stored is a plain
duplicate and `DuplicateWalletError` is raised during preparation.

For HD keyfiles "the secret is already stored" means the same mnemonic **on the
same root HD path**. A keyfile exported from a wallet on another root path is a
different wallet: the preview reports `existingSignerId: null`,
`importKeyfileAccounts` throws `KeyfileWalletNotFoundError`, and
`importWalletKeyfile` stores it as a separate wallet that signs with the keys of
its own addresses. Wallets stored with a legacy fingerprint are matched the same
way.

The decrypted account list is validated before anything is derived, and a
keyfile that breaks a rule is rejected with `InvalidKeyfileError`:

- 1 to `MAX_KEYFILE_ACCOUNTS` (1000) accounts, and a private-key keyfile holds
  exactly one;
- every name is non-blank and at most `MAX_KEYFILE_ACCOUNT_NAME_LENGTH` (128)
  characters;
- every HD account has an integer index between `0` and
  `Bip44Path.MAX_COMPONENT_VALUE` (`2^31 - 1`), and a private-key account has
  `index: null`;
- no two accounts share an index.

The same name limit applies to account creation and renaming. Hidden accounts
count toward the wallet's capacity for derivation and account imports.
Legacy accounts with overlong names can still be opened and exported. Rename
them within the limit before making a keyfile for re-import.

`options.accountIndexes` narrows the import to the listed derivation indexes.
An empty array is rejected, and an index the keyfile does not declare is
rejected by name (`InvalidKeyfileError`) rather than silently skipped.
`importKeyfileAccounts` still rejects an account whose key is already stored, so
re-importing an overlapping selection fails with `DuplicateAccountError` instead
of creating a twin.

`importKeyfileAccounts` updates an open wallet in place when the target wallet
happens to be open (`isExistingWalletOpen`), emitting `accountsChanged` and
`walletsChanged`; when the wallet is closed the accounts are persisted and will
be there the next time it is opened. Either way the import itself does not open
anything.

Transaction export:

`Client.getExportedTransactionsData` is temporarily disabled until the export
contract is resolved (issue #173). To export the rows already loaded through
`getTransactionsHistory`, pass them to `ExportKeyfileService.exportTransactions`
(see SERVICES.md).

Amount helpers (bound to the `nativeTokenDecimals` of the current network):

```ts
toExactAtomicAmount(amount: string): bigint     // exact, string only, rejects nonzero digits beyond the decimals
toDisplayAmount(atomicAmount: bigint): string
toAtomicAmount(amount: number | string): bigint // @deprecated, use toExactAtomicAmount
getTransferGasReserve(): bigint                 // the gas a transfer on the current network reserves
getMinPhloPrice(): Promise<bigint>              // the node minimum phlo price of the current network
getMaxPhloLimit(): Promise<bigint | null>       // the node maximum phlo limit of the current network, null when not reported
```

All three conversions read the decimals of the network selected **at the time of
the call**, so a value converted before a network switch must not be reused
after it. `toExactAtomicAmount` is the converter for user input: it never goes
through a floating-point `Number`; extra fractional zeros are accepted, and a
nonzero digit beyond the network's decimals throws instead of being truncated
(see
[UTILS.md](UTILS.md#amount-conversion)). `toAtomicAmount` is kept for
compatibility and truncates excess digits.

`getTransferGasReserve` is `ReservationAdapter.getTransferGasReserve()` for the
current network with the default phlo: `GasFee.MAX` on `scala`,
`DEFAULT_PHLO_LIMIT * minimum phlo price` on `rust`, where the minimum is the one
already read for the network (`DEFAULT_PHLO_PRICE` before the first read) and
the limit is the node maximum instead when that is lower.
`getMinPhloPrice` is `ApiClientManager.getNetworkSession().getMinPhloPrice()`:
it reads the minimum from the node on the first call after a network is
selected and returns the kept value afterwards (see
[NetworkSession](#networksession-srcdomainsnetworksessionindexts)).
`getMaxPhloLimit` is `ApiClientManager.getNetworkSession().getMaxPhloLimit()`:
the largest phlo limit the node accepts, read with the minimum in the same
request, or `null` when the node does not report one (Scala nodes, Rust nodes
before node PR #1081); an explicit `phloLimit` above it is refused before
signing. The native
token decimals themselves are read from the network record:
`client.getCurrentNetwork().config.nativeTokenDecimals`.

Persistence & teardown:

```ts
isActive(): boolean               // false once close() ran
clearPersistence(): Promise<void> // wipes storage + in-memory state, keeps the client usable
close(): Promise<void>            // releases managers, listeners, and API clients for good
```

`Client` extends [ClosableDomain](#closabledomain-srcdomainsclosabledomainindexts):
`close()` is idempotent and terminal. Every state-changing method is guarded by
`@EnsureActive` and throws `DomainClosedError` (status `410`) afterwards, so a
call that survives a teardown fails loudly instead of resurrecting a dead client.
Pure reads that cannot corrupt anything (`isWalletOpen`, `isWalletUnlocked`,
`getNetworks`, `getCurrentNetwork`, `isNetworkBusy`, `hasNetworkReservations`,
`getEventBus`, the amount helpers) stay callable.

Both `close()` and `clearPersistence()` first invalidate the lifecycle guard,
lock every open wallet, and close every reservation adapter, then **drain** the
operations still in flight (bounded by `DEFAULT_DRAIN_TIMEOUT_MS`, 10s) before
touching storage, so a transfer running concurrently with a logout cannot write
after the wipe. A deploy that has not left yet when its adapter closes is not
sent at all (see the submission table above).

`clearPersistence()` and `removeWallet()` are **exclusive** lifecycle actions:
while one of them runs, any new tracked operation — creating, opening, or
importing a wallet, deriving an account, a transfer, a deploy, a reservation
change — is rejected at once with `OperationsSuspendedError` (status `409`)
instead of starting against state that is being torn down. What happens to the
operations that were already running differs between the two:

- `clearPersistence()` invalidates the lifecycle guard before it drains (see
  above). Operations that were already running are waited for, but a wallet
  publication among them — an `openWallet`, a create, or an import that was still
  loading — is cancelled when it finishes: the loaded wallet is discarded and
  the call rejects with `WalletOperationCancelledError`. A keyfile accounts import
  is reported as cancelled the same way.
- `removeWallet()` does not invalidate the guard. Operations that were already
  running are drained, not cancelled; only a deploy of the removed wallet that
  has not been sent yet is cancelled, because its reservation adapter is closed
  first.

`removeWallet()` detaches the wallet first — it disappears from the client and
its reservation adapter is closed immediately — then waits for the operations
still in flight, and only then deletes the signer, its accounts, and its
persisted reservations from storage.

### Events

Subscribe through the event bus:

```ts
getEventBus(): IClientEventSource

interface IClientEventSource {
    on<TName extends TClientEventName>(name: TName, listener: TClientEventListener<TName>): TUnsubscribe;
    off<TName extends TClientEventName>(name: TName, listener: TClientEventListener<TName>): void;
}
```

```ts
enum ClientEvent {
    WALLETS_CHANGED = "walletsChanged",         // (wallets: Wallet[])
    ACCOUNTS_CHANGED = "accountsChanged",       // (walletId: string, accounts: Account[])
    NETWORK_CHANGED = "networkChanged",         // (network: INetworkRecord) deprecated, use NETWORKS_CHANGED
    NETWORKS_CHANGED = "networksChanged",       // (networksState: INetworksState) list or selection changed
    RESERVATIONS_CHANGED = "reservationsChanged", // (reservationsByWallet: TReservationsByWallet)
    NETWORK_BUSY_CHANGED = "networkBusyChanged",  // (networkId: NetworkId, isBusy: boolean)
    WALLET_LOCKED = "walletLocked",             // (walletId: string) manual lock and auto-lock expiry
    WALLET_FINGERPRINT_UPGRADED = "walletFingerprintUpgraded", // (walletId: string) legacy fingerprint rewritten on open
}
```

`walletFingerprintUpgraded` is transitional: it exists only while signers with a
legacy fingerprint can still be found in storage, and it will be removed in the
next major release together with the legacy lookup. It is emitted once per wallet,
by `Client.openWallet` only — opening through `WalletManager` directly upgrades
the record silently. If the client is closed while such an open is still running,
the record is upgraded but the event is not emitted, and it will not come later.

`on` returns its own unsubscribe, so a caller never has to keep the listener
reference around. Subscriptions can be added and dropped at any point in the
client's life, which is what separates the bus from the constructor-time
dispatcher: a component mounted long after `Client.create` can still listen.
`getEventBus` returns a frozen `on`/`off` view — `emit` and `clear` stay internal
so integrators cannot fire client events themselves. `close()` clears every
listener.

Listeners are isolated: a throwing or rejecting listener never breaks the emit
loop or the SDK operation that triggered it. Failures are routed to the optional
`onListenerError(name, error)` handler passed to `Client.create`, and a handler
that throws in turn is only logged. Listeners may be `async`; the bus does not
await them.

The legacy callback object is still supported and is now a thin bridge over the
bus:

```ts
interface IClientEventDispatcher {
    onWalletsChanged?(wallets: Wallet[]): void | Promise<void>;
    onAccountsChanged?(walletId: string, accounts: Account[]): void | Promise<void>;
    onNetworkChanged?(network: INetworkRecord): void | Promise<void>; // deprecated, use onNetworksChanged
    onNetworksChanged?(networksState: INetworksState): void | Promise<void>;
    onReservationsChanged?(reservationsByWallet: TReservationsByWallet): void | Promise<void>;
    onNetworkBusyChanged?(networkId: NetworkId, isBusy: boolean): void | Promise<void>;
    onWalletLocked?(walletId: string): void | Promise<void>;
    onWalletFingerprintUpgraded?(walletId: string): void | Promise<void>; // transitional, see above
}
```

Passing `eventDispatcher` to `Client.create` registers each present method as a
bus listener through `registerEventDispatcher`
(`src/fabrics/client/eventDispatcherBridge.ts`). Both styles can be used at once
and receive the same events.

`onReservationsChanged` carries every open wallet's reservations at once
(`TReservationsByWallet` — `Record<walletId, ITransactionReservation[]>`, current
network only). It is emitted by `ReservationAdapterManager`, which owns the
adapter callbacks: creating, removing, or clearing an adapter re-emits, and each
adapter re-emits when a reservation is added, confirmed, or expired. The `added`
edge is what lets a history view reload as soon as a transfer or deploy reserves
its funds, so `Client.transfer` and `Client.deploy` do not emit the event
themselves. `Client` emits it directly only where no reservation changes hands:
after `setNetwork`.

Key payload types: `ICreateHDWalletPayload` (`{ mnemonic, accountName, index? }`),
`ICreatePrivateKeyWalletPayload` (`{ privateKey, accountName }`),
`ITransferRequest` (`{ walletId, accountId, to, amount, shardId? }`, `amount` in atomic
units of the current network),
`IDeployRequest` (`{ walletId, accountId, term, phloLimit?, phloPrice?, shardId? }`).

---

## Wallet (`src/domains/Wallet/index.ts`)

Owns a `Signer` and a set of `Account`s (through an internal `AccountManager`).
A wallet is either private-key based or HD (mnemonic). The private constructor
is only reachable via the static factories.

Branded address type:

```ts
type Address = `1111${string}`; // brand-typed; produced by validated derivation
```

Wallet type:

```ts
enum WalletTypes {
    PRIVATE_KEY = "private-key",
    HD = "hd",
}
```

Factories:

```ts
Wallet.createPk(accountOptions: TCreateAccountPayload, secretProvider: SecretsProvider): Promise<Wallet>
Wallet.createHD(options: ICreateHDWalletOptions, secretProvider: SecretsProvider): Promise<Wallet>
Wallet.importKeyfile(payload: IImportKeyfileWalletPayload, passwordProvider: SecretsProvider): Promise<Wallet>
Wallet.restore(payload: IRestoreWalletPayload, passwordProvider: SecretsProvider): Promise<Wallet>
```

```ts
interface ICreateHDWalletOptions {
    pathOptions: TCreateHDPathWalletOptions;
    accountOptions: TCreateAccountPayload;
}

interface IImportKeyfileWalletPayload {
    walletType: WalletTypes;
    encryptedSecret: EncryptedData;
    accounts: TCreateAccountPayload[];
}
```

`createHD` no longer takes the mnemonic as a plain option. `ICreateHDWalletOptions`
carries only the derivation path and the first account; the recovery phrase
arrives inside the `SecretsProvider` as `{ password, secret: { seed } }`, the
same envelope every other secret already used. The mnemonic is therefore never a
loose string on an options object travelling through the call stack — it is
pulled from the provider closure at the moment it is needed. Callers that used to
pass `{ mnemonic, accountName, index }` now pass the phrase through the provider
instead.

`importKeyfile` builds a wallet from a decrypted wallet keyfile: it decrypts the
keyfile secret, mints a **new** signer for it through `createImportedSigner`
(a new signer id, freshly encrypted secret, and a freshly generated data key),
and recreates the declared accounts. Importing the same secret twice is prevented
above this layer, not here.

`restore` rebuilds a stored wallet. It decrypts the stored secret first and
recomputes the signer fingerprint from it instead of trusting the stored one, so
a wallet restored from a record with a legacy HD fingerprint already carries the
current, root-path-aware fingerprint in memory. `WalletManager.open` then writes
that value back to storage. Once every stored HD signer carries the new
fingerprint, the next major release will restore the stored value again (marked
`TODO(next-major)`).

Account access:

```ts
getId(): string
getType(): WalletTypes
getSigner(): Signer
getAccounts(): Account[]
getAccountsMap(): Map<string, Account>
getHiddenAccounts(): Account[]
getAccount(id: string): Account // throws UnknownAccountError for hidden or missing accounts
runAccountOperation<TResult>(accountId: string, operation: (account: Account) => Promise<TResult>): Promise<TResult>
```

A wallet holds no active account. `getAccount` resolves the target per call and
refuses an id from another wallet instead of silently falling back to a default,
and `runAccountOperation` is the single entry point for anything that signs on
behalf of one account: it resolves the account, registers it in the wallet's
account operation guard in shared mode for the duration, and hands it to the
callback.
Shared mode means several operations on the same account still run in parallel;
what the scope provides is a truthful answer to "is this account busy right now",
which `@EnsureAccountIsIdle` uses to keep a busy account from being hidden or
deleted mid-signing. Nesting is therefore safe — `ReservationAdapter.transfer`
wraps `Wallet.transfer`, and both take the same shared scope.

`getAccounts`, `getAccountsMap`, and ordinary account lookup expose visible
accounts. `getHiddenAccounts` exposes hidden entries for a restore action.
Hiding preserves the account ID, address, and derivation index. The root account
and the last visible account of an HD wallet cannot be hidden
(`AccountHideRejectedError`). A private-key wallet rejects both visibility
operations with `HDWalletOnlyOperationError`.

For an open wallet managed by `Client`, call `Client.hideAccount` or
`Client.unhideAccount` to persist the change and publish account and wallet
updates. The domain methods on a standalone `Wallet` change in-memory state.

Session (delegated to the `Signer`):

```ts
isUnlocked(): boolean
unlock(passwordProvider: SecretsProvider, options?: ISigningSessionOptions): Promise<void>
lock(): void
isPasswordValid(passwordProvider: SecretsProvider): Promise<boolean>
```

Mutations:

```ts
deriveAccount(payload: Omit<TCreateAccountPayload, "index">, passwordProvider: SecretsProvider): Promise<ICreatedAccountData> // HD only
addAccounts(accounts: Account[]): void
hideAccount(id: string): Account
unhideAccount(id: string): Account
removeAccount(id: string): Account // @deprecated, use hideAccount
updateAccount(id: string, payload: TEditableAccountOptions): void
```

Signing / transfer:

```ts
transfer(accountId: string, payload: ITransferDetails, passwordProvider?: SecretsProvider): Promise<string>
deploy(accountId: string, payload: TDeployDetails, passwordProvider?: SecretsProvider): Promise<string>
signDeploy(accountId: string, payload: TDeployDetails, passwordProvider?: SecretsProvider): Promise<SignedResult>
signTransfer(accountId: string, payload: ITransferDetails, passwordProvider?: SecretsProvider): Promise<SignedResult>
```

Behavior notes:

- `deriveAccount` is guarded by the `@OnlyHDWallet` decorator; calling it on a
  private-key wallet throws `HDWalletOnlyOperationError`. HD wallets allocate
  indexes from a counter that only advances. For a managed wallet, the SDK
  reserves the index in storage before saving the account, so a failed account
  write can leave a gap. Removing an account does not make its index available
  for derivation again.
- `removeAccount` is guarded three times. `@OnlyHDWallet` keeps it off private-key
  wallets, whose single account **is** the wallet — removing it would leave a
  wallet that can sign nothing while its secret stays in storage; use
  `Client.removeWallet` for that intent. `@EnsureAccountIsIdle` rejects an account
  that currently holds an operation scope with `AccountBusyError` (`409`), so a
  transfer, deploy, or reservation action in flight cannot have its account pulled
  out from under it. The last guard rejects removing the last remaining account of
  an HD wallet with `LastAccountRemovalError`, for the same reason as the first.
- `addAccounts` is the bulk counterpart used by keyfile account import. It adds
  the accounts to the internal `AccountManager` and reorders it by derivation
  index.
- `isPasswordValid` attempts a decrypt of the stored secret and reports the
  outcome as a boolean instead of throwing. It exists so an export can reject a
  wrong password up front with a precise error rather than failing halfway
  through serialization. Only `InvalidPasswordError` becomes `false`; a storage
  failure, a corrupted record, or an unsupported encryption version is rethrown,
  so a broken vault is never reported to the user as a typo.
- `transfer`, `deploy`, and `signDeploy` take the target `accountId` as their
  first argument, run inside `runAccountOperation`, and delegate to
  `ApiServiceRegistry.transactions`. An id that is not in this wallet fails with
  `UnknownAccountError` before anything else happens. `passwordProvider` is
  optional — when a session is active the signer uses the in-memory secret;
  otherwise the password is required or a `WalletLockedError` is thrown.
- `signDeploy` returns the signed `SignedResult` instead of a deploy id: it signs
  and stops, leaving submission to the caller. `deploy` is the same pipeline plus
  the node submission.
- `signTransfer` is the same split for transfers: it validates the recipient,
  builds and signs the transfer deploy, and returns it without submitting.
  `ReservationAdapter` uses `signTransfer` and `signDeploy` so that it knows the
  deploy id (the signature) and can persist the reservation **before** the deploy
  is sent to the node.

---

## Account (`src/domains/Account/index.ts`)

A single address inside a wallet, plus its asset portfolio. Created through the
static factory, which derives the address from the provided secret.

```ts
Account.create(accountOptions: TCreateAccountPayload, secretProvider: SecretsProvider): Promise<Account>
```

```ts
interface IAccountOptions {
    id?: string;
    name: string;
    index: number | null; // null for private-key accounts
    address: Address;
    publicKey: Uint8Array; // used for deployment-history lookups
    portfolioOptions?: IPortfolioOptions;
}
```

Methods:

```ts
getId(): string
getName(): string
getIndex(): number | null
getAddress(): Address
getPublicKey(): Uint8Array
getFingerprint(): string
listAssets(): Asset[]
getAsset(id: string): Asset | null
registerAsset(asset: Asset): void
setPrimaryAsset(id: string): void
update(options: TEditableAccountOptions): void   // { name? }
getNativeBalance(options?: IReadOptions): Promise<IBalanceData>
getBalance(options?: IReadOptions): Promise<IBalanceData> // @deprecated
getTransactionsHistory(networkId?: NetworkId, pagination?: Pagination): Promise<Transaction[]>
```

`getNativeBalance` and `getTransactionsHistory` read through
`ApiServiceRegistry.getInstance()`. `getTransactionsHistory` passes both the
address and the account's public key (`encodeBase16(getPublicKey())`) to
`AccountDataService`, so the result combines the account's **transfers** (matched
by address) and its **deployments** (matched by deployer public key),
de-duplicated by deploy id and sorted newest-first. `pagination` is forwarded to
the indexer as is, so it carries the paging limitation described under
[GraphqlParser](SERVICES.md#known-limitation-offset-and-limit-are-applied-twice).
Associated record shape:
`IAccountRecord = { id, signerId, name, index }`.

`getNativeBalance` returns the atomic amount and a native `Asset` descriptor
whose precision comes from the selected network. Reservation-adjusted balances
use the same native descriptor. The legacy portfolio still starts with
`DEFAULT_ASSET`. The deprecated `getBalance` follows the selected network for
the default native asset and retains the explicitly selected custom primary
asset for callers that use one.

`getFingerprint` returns `sha256(publicKey)` in hex, computed once in the
constructor by
[KeyFingerprintService](SERVICES.md#keyfingerprintservice-srcserviceskeyfingerprintindexts).
It is a stable, non-reversible identity for the key pair, used to detect that an
account is already stored without decrypting anything.

---

## Asset (`src/domains/Asset/index.ts`)

Token model. Defaults `decimals` to `NATIVE_TOKEN_DECIMALS_AMOUNT` (8).

```ts
new Asset(options: IAssetOptions) // { id, name, decimals?, contractAddress? }
getId(): string
getName(): string
getDecimals(): number
getContractAddress(): string | null
```

Associated types: `AssetId = string`, `Assets = Map<AssetId, Asset>`.

```ts
DEFAULT_ASSET: Asset                                     // "ASI", 8 decimals
getNativeAsset(config: IResolvedNetworkConfig): Asset    // "ASI" with the network's nativeTokenDecimals
```

`getNativeAsset` builds the native asset of a network from its resolved config:
the id and name of `DEFAULT_ASSET` with the network's `nativeTokenDecimals`.
`Client` uses it for balance reads and transfers, so amounts are formatted with
the precision of the network they belong to. `DEFAULT_ASSET` keeps 8 decimals
until Dev and DevNet both run with 18 (`TODO`).

---

## Signer (`src/domains/Signer/index.ts`, `Signer/HD`, `Signer/PK`)

Abstract signing boundary. Stores the `EncryptedData` secret and produces
signatures without leaking key bytes to callers. Concrete implementations are
`HDSigner` and `PrivateKeySigner`. It also owns the optional in-memory **signing
session** and the **data key** — the second encrypted secret, used for non-secret
user data at rest (currently transaction reservations).

```ts
abstract class Signer {
    getId(): string;
    getFingerprint(): string;
    getEncryptedSecret(): EncryptedData;
    getEncryptedDataKey(): EncryptedData;

    // data key
    resolveDataKey(passwordProvider?: SecretsProvider): Promise<string>;

    // session
    isUnlocked(): boolean;
    unlock(
        passwordProvider: SecretsProvider,
        options?: ISigningSessionOptions,
    ): Promise<void>;
    lock(): void;

    // password check without a session side effect
    isPasswordValid(passwordProvider: SecretsProvider): Promise<boolean>;

    abstract sign(
        payload: string,
        signingContext: TSigningContext,
    ): Promise<ISignedMessageResponse>;
}
```

```ts
type ISignedMessageResponse = { signature: Uint8Array; publicKey: Uint8Array };
type TPKSigningContext = { passwordProvider?: SecretsProvider };
type THDSigningContext = { passwordProvider?: SecretsProvider; index: number };
type TSigningContext = TPKSigningContext | THDSigningContext;

interface ISigningSessionOptions {
    autoLockMs?: number; // omitted -> DEFAULT_AUTO_LOCK_MS (15 min); <= 0 -> no session
    onAutoLock?: () => void;
}

interface ISignerRecord {
    id: string;
    type: WalletTypes;
    encryptedData: EncryptedData;
    encryptedDataKey: EncryptedData;
    fingerprint: string;
}

const SIGNER_KEY_PREFIX = "SIGNER"; // namespaces signer keys in the operation guard
```

Session lifecycle:

- The session itself lives in a dedicated
  [SigningSession](#signingsession-srcdomainssigningsessionindexts) object. The
  signer owns one for its whole life and delegates `isUnlocked` / `unlock` /
  `lock` to it, so the timer, the zeroization, and the cancellation rules sit in
  one place instead of being spread across `Signer`.
- `unlock` decrypts the secret **and** the data key once and hands both to the
  session, which arms an `AutoTimer` immediately. The timer is
  **fixed-duration**: it is never restarted on activity, so the session ends
  `autoLockMs` after unlock.
- `unlock` reads the session generation **before** decrypting and passes it to
  `hold`. If the wallet was locked or closed while the decryption was in flight,
  the generation no longer matches: the freshly decrypted secret is zeroized on
  the spot and `WalletOperationCancelledError` is thrown, instead of a stale
  unlock silently reopening a wallet the user just locked.
- The protected `resolveSecret(signingContext)` returns the in-memory secret when
  a session is active; otherwise it decrypts using `signingContext.passwordProvider`,
  and throws `WalletLockedError` when no password is available (locked/expired).
- `lock` clears the timer, zeroizes the private-key bytes when present, and drops
  the session (including the resolved data key). It is idempotent.

Fingerprint:

- `getFingerprint` returns the non-reversible identity of the stored secret,
  computed by
  [KeyFingerprintService](SERVICES.md#keyfingerprintservice-srcserviceskeyfingerprintindexts)
  when the signer fabric builds it. The fabric calls the single entry point
  `fromSecret(secret)`, which dispatches on the secret shape: `sha256(publicKey)`
  for a private-key signer, `sha256(publicKey || chainCode)` of the node at the
  root HD path (`m/44'/coin'/account'/change`) for an HD one.
- It is stored in plaintext next to the encrypted secret, which is what allows
  duplicate detection across locked wallets. It reveals no key material and,
  because the HD variant hashes the root-path node rather than the seed, two
  wallets restored from the same mnemonic on the same root path collide as
  intended, while the same mnemonic on another root path does not.
- Signers stored by `v2.0.0` and earlier hold the legacy HD fingerprint (the
  master node, without the root path). They are upgraded on the next open; see
  [Open vs unlocked](#open-vs-unlocked) and
  [LegacyFingerprintService](SERVICES.md#legacyfingerprintservice-srcserviceslegacyfingerprintindexts).

Data key:

- Generated by the signer fabric (`CryptoService.generateDataKeySecret`) at wallet
  creation and stored as `encryptedDataKey`, encrypted with the wallet password —
  so it is never derivable without the password.
- `resolveDataKey` mirrors `resolveSecret`: an active session returns the key it
  already holds, otherwise the optional `passwordProvider` decrypts it, and a
  missing provider fails closed with `WalletLockedError`.
- It never signs anything, which is the point of the separation: code that
  persists user data (today only `ReservationAdapter`) gets a key it can encrypt
  and decrypt with, while the signing secret stays behind the `Signer` boundary
  and is never handed out.

Both implementations derive the private key (HD derives at
`signingContext.index` from the stored root path), sign with `@noble/secp256k1`,
and zeroize any ephemeral private key after signing.

---

## SigningSession (`src/domains/SigningSession/index.ts`)

The in-memory signing session of one `Signer`, extracted so that holding a
decrypted secret is a single object with a single set of rules. Each `Signer`
constructs one at birth and keeps it for life; `hold` and `release` swap the
state inside it.

```ts
new SigningSession(signerId: string)

isActive(): boolean
getSecret(): TDecryptedSecret | null
getDataKey(): string | null
getSessionGeneration(): number

hold(currentGeneration: number, secrets: ISigningSessionSecrets, options?: ISigningSessionOptions): void
release(): void
```

```ts
type TDecryptedSecret = IPrivateKeyCredentials | IHDSecret;

interface ISigningSessionSecrets {
    secret: TDecryptedSecret;
    dataKeySecret: string;
}

interface ISigningSessionOptions {
    autoLockMs?: number; // omitted -> DEFAULT_AUTO_LOCK_MS (15 min); <= 0 -> no session
    onAutoLock?: () => void;
}
```

Every session is bounded. An omitted `autoLockMs` means
`DEFAULT_AUTO_LOCK_MS`, and a non-positive one means that no session is held at
all: `hold` releases the previous session, zeroizes the secret it was given, and
returns without installing it, so the signer stays locked. Before 2.1.0 both cases
produced a session that never auto-locked. A non-positive value is still accepted
rather than rejected for compatibility; the next major release will validate the
options and throw (marked `TODO(next-major)`).

The **generation counter** is what makes a lock beat a slow unlock. `release`
increments it unconditionally, even when there is nothing to release, so a caller
that read the generation before an `await` can tell that a lock happened in
between. `hold` compares the generation it was given with the current one and, on
a mismatch, zeroizes the secret it was handed and throws
`WalletOperationCancelledError` instead of installing it. Without that check, an
unlock started before a logout would quietly reopen the wallet after it.

`hold` also releases any previous session first, so re-unlocking never leaks the
old secret or leaves a second timer armed. `release` clears the timer, zeroizes
private-key bytes when the secret carries them, and drops the data key. It is
idempotent.

---

## AutoTimer (`src/domains/AutoTimer/index.ts`)

One-shot, restartable timer. A fresh `start()` cancels any pending timer first;
`delayMs <= 0` is a no-op (no auto-lock).

```ts
interface IAutoTimerOptions { delayMs: number; onElapsed: () => void }

new AutoTimer(options: IAutoTimerOptions)
isActive(): boolean
start(): void   // (re)arm; clears first, then schedules onElapsed after delayMs
clear(): void   // cancel a pending timer
```

`SigningSession` arms the timer once at unlock and never restarts it, giving a
**fixed** (non-sliding) session lifetime. `LifecycleGuard` uses a second instance
as the drain timeout.

---

## ClosableDomain (`src/domains/ClosableDomain/index.ts`)

Base class for domains with a terminal teardown. Implemented by `Client`.

```ts
interface IClosable {      // synchronous teardown, e.g. TransactionReservationsManager
    isActive(): boolean;
    close(): void;
}

interface IAsyncClosable { // asynchronous teardown
    isActive(): boolean;
    close(): Promise<void>;
}

abstract class ClosableDomain implements IAsyncClosable {
    isActive(): boolean;
    close(): Promise<void>;
    protected abstract onClose(): Promise<void>;
}
```

The two interfaces describe the same contract for objects that are not
`ClosableDomain` subclasses. `TransactionReservationsManager` implements
`IClosable`, and `ReservationAdapter` checks its manager through that interface
(`@EnsureReservationsManagerActive`) instead of depending on the concrete class.

`close()` flips the flag **before** awaiting `onClose()` and returns early on a
second call, so teardown runs exactly once and anything racing it already sees an
inactive domain. Subclasses put the actual release work in `onClose` and guard
their public methods with the `@EnsureActive` decorator, which throws
`DomainClosedError` (status `410`) once the flag is down. Nothing here revives a
closed domain: the contract is to construct a new one.

---

## LifecycleGuard (`src/domains/LifecycleGuard/index.ts`)

Tracks in-flight async work and tells the difference between "this finished" and
"this finished, but the world moved on". `ClientLifecycleGuard` extends it for
wallet publication.

```ts
class LifecycleGuard {
    invalidate(): void;                                     // bump the generation
    drain(timeoutMs?: number): Promise<void>;               // wait out pending work
    hasPendingOperations(): boolean;                        // anything still tracked
    track<T>(operation: () => Promise<T>): Promise<T>;
    run<T>(operation: () => Promise<T>, onInvalidated: (result: T) => Error): Promise<T>;
    runExclusive<T>(operation: () => Promise<T>): Promise<T>; // suspend new tracked work while it runs
}
```

- `track` registers the promise and always deregisters it, so `drain` knows what
  is still running. `Client.transfer`, `Client.deploy`, `Client.signDeploy`, and
  the reservation methods are tracked through the `@TrackOperation` decorator.
- `runExclusive` marks the guard as suspended for the duration of the operation:
  any `track` (and therefore any `run`) started meanwhile throws
  `OperationsSuspendedError` (`409`) at once, while work tracked earlier keeps
  running and can still be drained. `Client.clearPersistence` and
  `Client.removeWallet` run through it. A second exclusive action started during
  the first is refused the same way.
- `run` is `track` plus a generation check: the operation runs, and if
  `invalidate()` was called meanwhile, `onInvalidated(result)` turns the finished
  result into the error to throw. The callback receives the result so it can
  dispose of it — this is how a wallet published after a logout gets discarded
  rather than orphaned.
- `drain` races the pending set against a timeout (`DEFAULT_DRAIN_TIMEOUT_MS`,
  10s) and never rejects: it uses `allSettled`, because the point is to wait for
  quiet, not to inspect outcomes. The timeout bounds a hung request so a logout
  cannot block forever.

`Client` calls `invalidate()` first and `drain()` second in both
`clearPersistence` and `close`, so in-flight operations are marked stale before
the wait and cannot commit after it.

`KeyedLifecycleGuardService` (`src/services/KeyedLifecycleGuard`) keeps one
`LifecycleGuard` per key. `ReservationAdapter` uses it, keyed by signer id, to
track deploy submissions: reopening a wallet drains that signer's submissions,
and `hasPendingOperations(key)` tells whether one outlived the drain timeout.

---

## CustomError (`src/domains/CustomError/index.ts`)

Public error taxonomy so integrators can branch on a machine-readable `code` and
an HTTP-style `status` instead of matching message strings.

```ts
class CustomError extends Error {
    readonly code: CustomErrorCode;
    readonly status: number;
}
```

Wallet and account errors:

| Class | Code | Status | Extra fields |
| --- | --- | --- | --- |
| `WalletLockedError` | `WALLET_LOCKED` | `403` | — |
| `HDWalletOnlyOperationError` | `HD_WALLET_ONLY_OPERATION` | `403` | `operation` |
| `DuplicateWalletError` | `DUPLICATE_WALLET` | `409` | `existingSignerId` |
| `DuplicateAccountError` | `DUPLICATE_ACCOUNT` | `409` | `existingSignerId`, `existingAccountId` |
| `WalletActionInProgressError` | `WALLET_ACTION_IN_PROGRESS` | `409` | `action`, `signerId` |
| `WalletOperationCancelledError` | `WALLET_OPERATION_CANCELLED` | `409` | `signerId` |
| `LastAccountRemovalError` | `LAST_ACCOUNT_REMOVAL` | `409` | `walletId`, `accountId` |
| `UnknownAccountError` | `UNKNOWN_ACCOUNT` | `404` | `walletId`, `accountId` |
| `AccountBusyError` | `ACCOUNT_BUSY` | `409` | `walletId`, `accountId` |
| `ReservationActionInProgressError` | `RESERVATION_ACTION_IN_PROGRESS` | `409` | `action`, `networkId`, `accountId?` |

Keyfile errors:

| Class | Code | Status | Extra fields |
| --- | --- | --- | --- |
| `InvalidKeyfileError` | `INVALID_KEYFILE` | `400` | — |
| `InvalidKeyfilePasswordError` | `INVALID_KEYFILE_PASSWORD` | `401` | — |
| `KeyfileWalletNotFoundError` | `KEYFILE_WALLET_NOT_FOUND` | `404` | — |

Storage schema errors (all extend `StorageSchemaError` except the chain one):

| Class | Code | Status | `isStorageIntact` | Extra fields |
| --- | --- | --- | --- | --- |
| `StorageVersionDowngradeError` | `STORAGE_VERSION_DOWNGRADE` | `409` | `true` | `storedVersion`, `supportedVersion` |
| `StorageMigrationInterruptedError` | `STORAGE_MIGRATION_INTERRUPTED` | `409` | `false` | `pendingVersion`, `reason` |
| `StorageMigrationFailedError` | `STORAGE_MIGRATION_FAILED` | `500` | `true` | `failedVersion`, `description`, `storedVersion`, `migrationError` |
| `StorageMigrationRollbackError` | `STORAGE_MIGRATION_ROLLBACK_FAILED` | `500` | `false` | `failedVersion`, `failures`, `migrationError` |
| `StorageMigrationChainError` | `STORAGE_MIGRATION_CHAIN_INVALID` | `500` | n/a | `violation`, `versions` |

Crypto and decryption errors:

| Class | Code | Status | Extra fields |
| --- | --- | --- | --- |
| `InvalidPasswordError` | `INVALID_PASSWORD` | `403` | `details` |
| `CorruptedDataError` | `CORRUPTED_DATA` | `422` | `source` |
| `UnsupportedEncryptionVersionError` | `UNSUPPORTED_ENCRYPTION_VERSION` | `400` | `version`, `supportedVersion` |
| `KeyDerivationError` | `KEY_DERIVATION_FAILED` | `500` | `reason` |

Runtime and network errors:

| Class | Code | Status | Extra fields |
| --- | --- | --- | --- |
| `DomainClosedError` | `DOMAIN_CLOSED` | `410` | `domainName` |
| `OperationsSuspendedError` | `OPERATIONS_SUSPENDED` | `409` | — |
| `NetworkBusyError` | `NETWORK_BUSY` | `409` | `networkId` |
| `StorageOperationError` | `STORAGE_OPERATION_FAILED` | `500` | `operation`, `target`, `reason` |
| `DeployTimeoutError` | `DEPLOY_TIMEOUT` | `408` | `deployId`, `timeoutMs` |
| `UnsupportedValidatorOperationError` | `UNSUPPORTED_VALIDATOR_OPERATION` | `400` | Rust profile required |
| `DeployExecutionError` | `DEPLOY_EXECUTION_FAILED` | `422` | `deployId` |
| `PosResultUnavailableError` | `POS_RESULT_UNAVAILABLE` | `502` or `429` | `deployId`, optional `retryAtMs`, `resumeAtMs` |
| `ApiRequestError` | `API_REQUEST_FAILED` | `502` | `source`, `operation`, `reason` |
| `DeploySubmissionRejectedError` | `DEPLOY_SUBMISSION_REJECTED` | `400` | `source`, `operation`, `reason` (extends `ApiRequestError`) |
| `DeployRefusalError` | set by the subclass | set by the subclass | `deployId`, `retryable`, `retryAfterMs` (extends `DeploySubmissionRejectedError`) |
| `DeployAdmissionRefusedError` | `DEPLOY_ADMISSION_REFUSED` | `503` | `admissionCode` (extends `DeployRefusalError`) |
| `DeployRefusedError` | `DEPLOY_TOO_LARGE` | `413` | `rejectionCode` (extends `DeployRefusalError`) |
| `DeployRefusedError` | `DEPLOY_EXPIRED`, `DEPLOY_WINDOW_INVALID` | `400` | `rejectionCode` |
| `DeployRefusedError` | `VALIDATOR_NOT_BONDED` | `503` | `rejectionCode` |
| `DeployQueueRefusedError` | `DEPLOY_QUEUE_FULL`, `DEPLOY_QUEUE_UNAVAILABLE` | `503` | `queueCode`, `queueCause` (extends `DeployRefusalError`) |
| `DeploySubmissionUnknownError` | `API_REQUEST_FAILED` | `502` | `deployId` (extends `ApiRequestError`) |
| `DeployVerdictError` | `DEPLOY_VERDICT_REJECTED`, `DEPLOY_VERDICT_EXPIRED`, `DEPLOY_VERDICT_FAILED` | `422` | `deployId`, `state`, `detail` |
| `BalanceUnavailableError` | `BALANCE_UNAVAILABLE` | `502` | `address`, `reason` |

Supporting enums:

```ts
enum WalletAction {
    OPEN = "OPEN",
    DERIVE_ACCOUNT = "DERIVE_ACCOUNT",
    SAVE_ACCOUNTS = "SAVE_ACCOUNTS",
    SUBMIT_DEPLOY = "SUBMIT_DEPLOY", // a deploy submission still in flight blocks reopening
}

enum ReservationAction {
    ADD = "ADD",
    UPDATE = "UPDATE",
    REMOVE = "REMOVE",
    TRANSFER = "TRANSFER",
    DEPLOY = "DEPLOY",
    NETWORK_CLEANUP = "NETWORK_CLEANUP",
}

enum CorruptedDataSource {
    ENCRYPTED_SALT = "the salt of the encrypted payload",
    ENCRYPTED_IV = "the initialization vector of the encrypted payload",
    ENCRYPTED_CONTENT = "the content of the encrypted payload",
    WALLET_SECRET = "the decrypted wallet secret",
    RESERVATION_DATA = "the decrypted transaction reservation",
}

enum StorageOperation {
    OPEN_DATABASE = "open the database",
    CREATE_TABLE = "create the table",
    DROP_TABLE = "drop the table",
    RUN_TRANSACTION = "run a transaction on the table",
    FINISH_TRANSACTION = "finish an aborted transaction on the table",
}

enum ApiSource {
    NODE = "node api",
    GRAPHQL = "graphql api",
}

enum UnknownErrorReason {
    STORAGE = "browser storage did not report a reason",
    STORAGE_MIGRATION = "the storage migration did not report a reason",
    NODE_API = "node api did not report a reason",
    GRAPHQL_API = "graphql api did not report a reason",
    CRYPTO = "the crypto engine did not report a reason",
}

enum StorageMigrationChainViolation {
    DUPLICATE_VERSION = "DUPLICATE_VERSION",
    VERSION_OUT_OF_RANGE = "VERSION_OUT_OF_RANGE",
    MISSING_MIGRATION = "MISSING_MIGRATION",
}

enum StorageMigrationInterruptionReason {
    ROLLBACK_FAILED = "ROLLBACK_FAILED",
    MIGRATION_NOT_RESUMABLE = "MIGRATION_NOT_RESUMABLE",
    MIGRATION_NOT_FOUND = "MIGRATION_NOT_FOUND",
}
```

`WalletLockedError` is thrown by the signing path when there is no active session
and no password was supplied — i.e. the session is locked or expired. Its `403`
status lets a frontend treat it like an expired auth token and re-prompt for the
password, distinct from a transport/server error.

`NetworkBusyError` is thrown when a network is switched, updated, or removed
while it still has an operation in flight; it carries the offending `networkId`,
and its `409` status marks it as a conflict the caller can retry once the network
goes idle. Updates and removals are refused before they join the network write
queue, so the error is immediate. See
[NetworkBusyRegistry](#networkbusyregistry-srcdomainsnetworkbusyregistryindexts).

`DuplicateWalletError` and `DuplicateAccountError` are thrown while creating a
wallet whose key fingerprint is already stored. They name the existing owner
(`existingSignerId`, and for accounts `existingAccountId`) so a UI can point at
it instead of just refusing. Because matching runs on fingerprints, the check
works without opening or decrypting anything. For HD wallets the fingerprint
covers the root HD path, so the same mnemonic on another root path is not a
duplicate.

`WalletActionInProgressError` marks a second concurrent attempt at the same
guarded action on the same signer — opening the same wallet twice, or deriving
two accounts at once. `action` says which one. `SUBMIT_DEPLOY` is the case where
a wallet is reopened while one of its deploy submissions is still unsettled after
`SUBMISSION_SETTLE_TIMEOUT_MS`. See
[WalletOperationGuardService](SERVICES.md#walletoperationguardservice-srcserviceswalletoperationguardindexts).

`ReservationActionInProgressError` is its equivalent for reservations, keyed by
network instead of by signer. It carries the `action` that is already running
(`ReservationAction`), the `networkId` it holds, and the `accountId` when the
conflict is per-account rather than network-wide. Two transfers from one account,
an update racing a removal of the same reservation, or a reservation write racing
a network wipe all surface as this error. See
[ReservationOperationGuardService](SERVICES.md#reservationoperationguardservice-srcservicesreservationoperationguardindexts).

`WalletOperationCancelledError` means the operation completed but its result was
thrown away because the wallet was locked, closed, or logged out while it was
running: a cancelled unlock (see
[SigningSession](#signingsession-srcdomainssigningsessionindexts)) or a wallet
published after teardown (see
[LifecycleGuard](#lifecycleguard-srcdomainslifecycleguardindexts)). It is not a
failure to retry blindly; the user's intent changed.

`HDWalletOnlyOperationError` is raised by the `@OnlyHDWallet` decorator and names
the `operation` it guarded, taken from the decorated method. It covers
`deriveAccount` and `removeAccount`, both of which are meaningless on a
private-key wallet that owns exactly one account.

`LastAccountRemovalError` refuses to empty a wallet: removing the only remaining
account would leave a wallet that can sign nothing while its secret stays in
storage. It carries both ids so a UI can explain which wallet is affected, and
`Client.removeWallet` remains the way to actually get rid of the wallet.

`UnknownAccountError` and `AccountBusyError` are the two failures of addressing
an account by id, now that no call falls back to an active account.
`UnknownAccountError` (`404`) says the id does not belong to that wallet — a
stale id from a removed account, or an id from a different wallet — and is raised
by `Wallet.getAccount`, which every account-scoped call goes through.
`AccountBusyError` (`409`) says the account is addressable but currently holds an
operation scope; `@EnsureAccountIsIdle` raises it on `removeAccount` while a
transfer, deploy, or reservation action for that account is still running. Both
carry `walletId` and `accountId`, and `409` is the retryable one.

`DomainClosedError` is thrown by `@EnsureActive` on a domain that has already
been closed. Its `410` status says the resource is permanently gone: build a new
`Client` rather than retry. The reservation side raises it too: a deploy whose
wallet was closed before the deploy left is not submitted, and a deploy-watch
subscription opened on a closed reservations manager receives it through
`onError` straight away instead of waiting for events that will never come.

`OperationsSuspendedError` (`409`) is thrown while `clearPersistence` or
`removeWallet` is running: new operations are refused until the exclusive action
ends. It is retryable once that action has finished.

`BalanceUnavailableError` replaces the old "unreadable balance reads as zero"
behaviour. It carries the `address` and a human-readable `reason` (transport
failure, a vault error string, an unparsable amount, or a missing expression),
and its `502` status marks it as an upstream problem rather than an empty
account. Callers must now handle it explicitly: a caught error is no longer the
same thing as `0`.

### Typed failures instead of anonymous errors

Decryption, storage, and node access used to fail with a bare `Error` carrying a
string assembled at the throw site. Anything a caller wanted to branch on had to
be matched against that string. Those paths now throw typed errors, and every one
of them keeps its cause in a structured field rather than only in the message.

`InvalidPasswordError` (`403`) is thrown by `CryptoService.decryptWithPassword`
when AES-GCM authentication fails. That is the only meaning of a failed
`crypto.subtle.decrypt` on well-formed input: the key derived from the password
is wrong. It carries optional `details` for callers that need to say _which_
password failed. The keyfile path catches it and re-throws
`InvalidKeyfilePasswordError`, so the keyfile taxonomy stays intact, and
`Signer.isPasswordValid` now returns `false` only for this error and rethrows
anything else — a storage or crypto-engine failure is no longer reported to the
user as a wrong password.

`CorruptedDataError` (`422`) separates "the ciphertext is damaged" from "the
password is wrong". `source` (a `CorruptedDataSource`) names the part that failed
to read: the salt, the IV, or the content of the encrypted payload when it is not
valid base64 or has an impossible length, or the decrypted wallet secret or
reservation when it decrypts successfully but does not match its expected shape.
The two cases need different UI: one is retryable with another password, the
other is not.

`UnsupportedEncryptionVersionError` (`400`) replaces the old
`Unsupported version N` string thrown for an encrypted payload from a build with
a different crypto profile. It carries both `version` and `supportedVersion`.

`KeyDerivationError` (`500`) covers a PBKDF2 failure inside WebCrypto itself,
which is an environment problem (a missing or restricted `crypto.subtle`), not a
user error.

`StorageOperationError` (`500`) is what `BrowserStorage` throws instead of the
four different `Failed to ...` strings: `operation` says what IndexedDB was asked
to do, `target` names the database or table, and `reason` carries whatever the
underlying request reported. An aborted transaction reports
`FINISH_TRANSACTION`, which previously had no reason at all.

`ApiRequestError` (`502`) wraps a failed node or indexer call. `source` is
`ApiSource.NODE` or `ApiSource.GRAPHQL`, `operation` names the SDK call site, and
`reason` carries the upstream message. A GraphQL response with a non-empty
`errors` array is joined into one `reason` rather than being stringified as raw
JSON.

`DeploySubmissionRejectedError` is the `ApiRequestError` that is known to be
final: the node refused the deploy, so it did not and will not land, and the
reservation behind it is released. `DeployService.submitSignedDeploy` classifies
a failed submission in this order:

1. HTTP `409` with `error: "duplicate_deploy"` is not an error: the node already
   has this deploy, and the local signature is returned as the deploy id.
2. HTTP `503` with an admission code (`deploy_pool_busy`,
   `deploy_admission_busy`) is `DeployAdmissionRefusedError`, `retryable: true`.
3. HTTP `503` with a queue code is `DeployQueueRefusedError`:
   `deploy_queue_full` is `DEPLOY_QUEUE_FULL`, `node_unavailable` and
   `deploy_queue_stopped` are `DEPLOY_QUEUE_UNAVAILABLE`. `retryAfterMs` comes
   from the `Retry-After` header (seconds or an HTTP date, `parseRetryAfterMs`).
   For a full queue, `queueCause` is the node's `cause` (`validator`,
   `validator_idle`, `shard`, `storage`, `deployer_share`) and stays
   `undefined` for an older node or an unknown cause. A full queue is
   `retryable` only with the cause `deployer_share`; an unavailable queue is
   always `retryable`.
4. A rejection code together with its status is `DeployRefusedError`:
   `deploy_too_large` (`413`), `deploy_expired` and `invalid_deploy_window`
   (`400`), `validator_not_bonded` (`503`). Only `invalid_deploy_window` is
   `retryable`.
5. Any other HTTP `4xx` (`isRejectedByServer`, see
   [Guards](UTILS.md#guards-srcutilsguardsindexts)) is a plain
   `DeploySubmissionRejectedError`; its `reason` is the node's non-blank
   `message` when the body has one (for example a `400` `illegal_argument`
   "Phlo price 1 is less than minimum price ..."), otherwise the transport
   message.
6. Anything else (no response, a timeout, an unrecognized `5xx`) is
   `DeploySubmissionUnknownError` carrying the local `deployId`, and so is a
   successful answer whose deploy id is missing, not a string, or differs from
   the signature ("Unexpected acceptance response").

The refusal classes share `DeployRefusalError` (`deployId`, `retryable`,
`retryAfterMs`), and their `reason` is the node's non-blank `message` from the
response body when it has one. `retryable` means the same request may succeed
later; the SDK never resends on its own, and a retry is a new signed deploy.
`DeploySubmissionUnknownError` keeps the `API_REQUEST_FAILED` code, status `502`
and the upstream `reason` that a failed submission had before, so existing
handling keeps working; recognize it with `instanceof`. Every other submission
failure keeps the reservation, because the deploy may still have been accepted.

`DeployVerdictError` (`422`) ends a deploy watch, not a submission: the node
accepted the deploy and later reported it `Rejected` (released from the queue
and refused, never executed), `Expired` (its effects did not reach finalized
state) or `Failed` (executed and failed). `state` is the verdict, `detail` the
validator's explanation when it sent one, and each verdict has its own code
(`DEPLOY_VERDICT_REJECTED`, `DEPLOY_VERDICT_EXPIRED`, `DEPLOY_VERDICT_FAILED`).
A verdict releases the reservation (see
[DeployStatusPoller](SERVICES.md#deploystatuspoller-srcservicesdeploystatuspollerindexts)).

`DeployTimeoutError` (`408`) is raised by `DeployStatusPoller` when a deploy is
not finalized within the watch timeout. Its message says explicitly that the
deploy may still be processed by the network, because a timeout here is not proof
of failure — and its `408` status keeps it distinct from an `ApiRequestError`
caused by an unreachable node.

Every one of these reads its upstream cause through `getErrorMessage`, which
falls back to an `UnknownErrorReason` constant naming the subsystem that stayed
silent. The practical effect is that no SDK error can surface with an empty
message, and a thrown non-`Error` value (a string, a DOM exception, a rejected
object) no longer degrades into `[object Object]`.

`IErrorContext` (`{ context: string }`) is the small shape passed to
`ensureValid` and to the internal balance checks so a validation failure names
the method it came from. See [Validators](UTILS.md#validators-srcutilsvalidatorsindexts).

### Keyfile errors

`InvalidKeyfileError` (`400`) covers everything structurally wrong with a
keyfile: not JSON, not an object, the wrong `type` tag, an unsupported `version`,
a missing or malformed encrypted section, an account list that fails validation
(too many accounts, a blank or over-long name, an HD index that is missing or
outside the BIP-32 range, an index on a private-key account), duplicate account
indexes, a secret that does not match the declared wallet type, or a requested
account index the keyfile does not declare. Its message names the specific
problem. The limits are listed in
[Importing a wallet keyfile](#importing-a-wallet-keyfile).

`InvalidKeyfilePasswordError` (`401`) is separate on purpose: the keyfile is
well-formed but the password does not decrypt it. Splitting it from
`InvalidKeyfileError` lets a UI re-prompt for the password instead of telling the
user their file is broken. It is also what `exportWalletKeyfile` throws when the
password does not match the wallet being exported.

`KeyfileWalletNotFoundError` (`404`) is raised by `importKeyfileAccounts` when
no stored wallet matches the keyfile's secret and, for HD keyfiles, its root HD
path, so there is nothing to add the accounts to. The caller should use `importWalletKeyfile` instead;
`previewWalletKeyfileImport` tells the two cases apart before either is called.

### Storage schema errors

These are raised during `Client.create`, before any wallet exists. The whole
family exposes `isStorageIntact`, which is the field an integrator actually needs
to decide what to tell the user:

- `isStorageIntact: true` — the persisted data is untouched and still readable.
  The right response is to stop and fix the environment (usually: update the
  SDK), not to wipe anything.
- `isStorageIntact: false` — storage may hold partially migrated data. It cannot
  be repaired automatically and must be restored from an export or re-imported.

`StorageVersionDowngradeError` means the data was written by a newer SDK build
than the one reading it. Nothing was touched, hence `isStorageIntact: true`.

`StorageMigrationFailedError` means a migration threw and was **successfully
rolled back**: storage is back on `storedVersion` and the previous build can
still read it. It carries the original `migrationError` for diagnostics.

`StorageMigrationInterruptedError` means a previous run stopped mid-migration
(a closed tab, a crash) and the state cannot be resumed. `reason` says why:
`ROLLBACK_FAILED`, `MIGRATION_NOT_RESUMABLE` (the migration declared itself
non-resumable), or `MIGRATION_NOT_FOUND` (this build does not know the version
that was in flight, typically an SDK downgrade).

`StorageMigrationRollbackError` is the worst case: a migration failed **and** the
rollback failed too. `failures` lists what could not be restored.

`StorageMigrationChainError` is a **developer error, not a user error** - it
means the SDK's own migration list is malformed: two migrations claiming one
version, a version outside the supported range, or a gap that would require
skipping a step. It is a `CustomError` rather than a `StorageSchemaError` because
storage was never reached; `500` and the `violation` field mark it as a build
defect to fix in the SDK.

---

## SecretsProvider (`src/domains/SecretsProvider/index.ts`)

Thin closure wrapper that hands out secret material on demand. The provider
function is stored in a private field and invoked by `getSecret()`. Callers
supply different shapes depending on the flow (password only, password + secret,
HD secret, private-key credentials).

```ts
new SecretsProvider(providerInterface: () => any)
getSecret(): any
```

Secret shapes (all in this module):

```ts
interface IPasswordCredentials {
    password: string;
}
interface IPrivateKeyCredentials {
    privateKey: Uint8Array;
}
interface ISeedCredentials {
    seed: string;
}
interface IHDSecret extends ISeedCredentials {
    rootHDPath: Bip44Path;
}
interface IHDSecretRecord extends ISeedCredentials {
    rootHDPath: string;
} // serialized form

interface IStoredPrivateKeySecret {
    privateKey: unknown;
} // as it comes back out of the vault, before validation

type TStoredSecret = IHDSecretRecord | IStoredPrivateKeySecret;
type TDecryptedSecret = IPrivateKeyCredentials | IHDSecret;
```

`TDecryptedSecret` is the union of everything a signer can hold once decrypted.
It lives here rather than on `Signer` or `SigningSession` because this module
owns the secret shapes; the session, the signer, the fabric, and the keyfile
import path all consume the same type from one place.

`TStoredSecret` is the same material one step earlier: what `JSON.parse` returns
from a decrypted vault record, before anything has checked it. Its `privateKey`
is `unknown` on purpose — the serialized form may be a `Uint8Array`, a Node
`Buffer` JSON envelope, or an index-keyed object, and which one it is decides
nothing about whether the bytes are a usable key. `isStoredSecret` is the guard
that turns one into the other: it requires either a private key that survives
`toUint8Array` and lies inside the secp256k1 range, or a valid BIP-39 mnemonic
with a parseable BIP-44 root path. A record that decrypts but fails this check
raises `CorruptedDataError` instead of being fed to the signer.

Every secret now travels through a provider, including the HD recovery phrase.
`Wallet.createHD` used to receive the mnemonic as a plain option field alongside
a password provider; it now receives one provider yielding
`{ password, secret: { seed } }`. The phrase is read from the closure at the
moment of derivation rather than sitting on an options object passed down the
call stack.

---

## Bip44Path (`src/domains/Bip44Path/index.ts`)

Value object for a `m/44'/coinType'/account'/change/index` path with validation.

```ts
new Bip44Path(options: IBip44PathOptions) // { coinType, account?, change?, index? }
Bip44Path.parse(pathString: string): Bip44Path
Bip44Path.isValid(pathString: string): boolean // parse without throwing
Bip44Path.fromOptions(options: IBip44PathOptions): Bip44Path
```

Accessors / mutators (each mutator validates its range):

```ts
getCoinType() / setCoinType(value)
getAccount()  / setAccount(value)
getChange()   / setChange(value)   // 0 or 1
getIndex()    / setIndex(value)
toString(): string         // full path, m/44'/coinType'/account'/change/index
toRootPathString(): string // without the index, m/44'/coinType'/account'/change
toOptions(): IBip44PathOptions
clone(): Bip44Path
nextIndex(): Bip44Path // clone with index + 1
```

Every component is an integer in `0 … 2^31 - 1` (`Bip44Path.MAX_COMPONENT_VALUE`),
the BIP-32 non-hardened range; `change` is further restricted to `0` or `1`. The upper bound matters because a
value above it silently overflows into the hardened space when the path is
converted to indexes, which would derive a different key than the string says.
Both the constructor and the mutators enforce it, so an existing path cannot be
mutated out of range after construction.

`parse` is strict about the string form as well:

- the purpose must be exactly `44'`;
- `coinType` and `account` must be hardened (BIP-44 requires it), and the
  apostrophe is stripped only after that has been checked — a non-hardened
  `m/44'/60/0/0/0` is rejected rather than quietly parsed as hardened;
- `change` and `index` must not be hardened;
- every component must be a canonical decimal number: no leading zeros, no sign,
  no whitespace, nothing `parseInt` would accept by reading a numeric prefix and
  discarding the rest. `044'`, `+1`, and `0x10` are all rejected.

`isValid` is the non-throwing form, used by the stored-secret guard to check a
persisted `rootHDPath` before deriving anything from it.

`toRootPathString` is the part of the path shared by every account of one HD
wallet. `KeyFingerprintService.fromHDSecret` derives the wallet fingerprint from
the node at that path, which is why two wallets with one mnemonic but different
root paths are told apart, while accounts of one wallet are not.
`MAX_COMPONENT_VALUE` is also the upper bound for account indexes in a wallet
keyfile.

---

## Network (`src/domains/Network/index.ts`)

Network identity, per-network endpoint config, and the runtime-registry record
shape. `NetworkId` and `NetworkName` are both `string`: the `id` is the stable
key, the `name` is editable display data.

```ts
type NetworkId = string;
type NetworkName = string;

interface INetworkEndpoints {
    ValidatorURL: string;
    ReadOnlyURL: string;
    IndexerURL: string;
}

interface INetworkServiceUrls {
    BridgeBackendURL?: string;
    ExplorerURL?: string;
    FaucetURL?: string;
}

interface INetworkConfig extends INetworkEndpoints, INetworkServiceUrls {
    nodeApiProfile: NodeApiProfile; // required: which node implementation this network runs
    shardId?: string;               // expected validator shard, if configured
    nativeTokenDecimals?: number;   // 0…18, defaults to 8; TODO(next-major): required
}

interface IResolvedNetworkConfig extends INetworkConfig {
    nativeTokenDecimals: number;    // always set on a record the SDK returns
}

type TNetworksConfig = Record<NetworkName, INetworkConfig>; // built-in config keyed by name

interface INetworkRecord {
    id: NetworkId;
    name: NetworkName;
    config: IResolvedNetworkConfig;
    isDefault: boolean; // true = built-in (immutable); false = custom (editable/removable)
}

interface INetworkRecordInput extends Omit<INetworkRecord, "config"> {
    config: INetworkConfig; // accepted where a record is passed in; TODO(next-major): remove
}

interface IPersistedNetworkRecord {
    id: NetworkId;
    name: NetworkName;
    config: INetworkConfig; // storage rows carry no isDefault flag
}

interface INetworkUpdate {
    name?: NetworkName;
    config?: Partial<INetworkConfig>;
}

interface INetworksState {
    networks: INetworkRecord[];
    selectedNetwork: INetworkRecord;
} // payload of networksChanged and the result of getNetworksState()

interface INetworkContext {
    networkId: NetworkId;
    name: NetworkName;
    config: IResolvedNetworkConfig;
    clients: IApiClients;
    api: NodeApiAdapter;
}

interface INetworkContextInput extends Omit<INetworkContext, "config"> {
    config: INetworkConfig; // accepted by ApiWorker / DeployStatusPoller; TODO(next-major): remove
}

type TNetworkBusyListener = (networkId: NetworkId, isBusy: boolean) => void;

const NETWORK_URL_FIELDS: (keyof INetworkEndpoints)[];   // allowlist used by URL validation
const NETWORK_SERVICE_URL_FIELDS: (keyof INetworkServiceUrls)[];
const NETWORK_CONNECTION_FIELDS: (keyof INetworkConfig)[]; // node/indexer URLs + nodeApiProfile
const NETWORK_CONFIG_FIELDS: (keyof INetworkConfig)[];     // connection, precision and service URL fields
```

Built-in networks come from the `TNetworksConfig` passed to `Client.create`
(their `id` equals their `name`). Custom networks get a generated `id` and are
persisted via `CustomNetworksStorageRepository`.

`INetworkEndpoints` exists so URL validation iterates a type-derived allowlist
(`NETWORK_URL_FIELDS`) instead of every config key — without it, adding the
non-URL `nodeApiProfile` field would make validation reject it as an invalid URL.
`NETWORK_URL_FIELDS` is derived from a `Record<keyof INetworkEndpoints, true>`
map, so adding a fourth endpoint without updating the allowlist fails to compile.
`NETWORK_SERVICE_URL_FIELDS` is derived from `INetworkServiceUrls` in the same
way and lists the optional bridge backend, explorer, and faucet URLs.

The service URLs are per-network metadata for SDK consumers. A provided value
must be a non-empty absolute HTTP(S) URL. They can be omitted from built-in and
custom configs, including custom networks stored before these fields existed.
They are exposed through network records such as `Client.getCurrentNetwork()`
and are persisted with custom networks. The bridge URL is a base URL; consumers
construct their own API requests.

`nodeApiProfile` is required on every network, built-in and custom alike: it
decides which HTTP contract and which Rholang terms are used, and a silent
default would send legacy-shaped requests to a new node. See
[NodeApiProfile](#nodeapiprofile-srcdomainsnodeapiprofileindexts).

`nativeTokenDecimals` is the precision of the network's native token: 1 ASI is
`10^nativeTokenDecimals` atomic units. It is a setting of the network, not of
the node API profile, and it comes only from the network config; the SDK does
not ask the node for it. An integer from `0` to `MAX_NATIVE_TOKEN_DECIMALS`
(18) is accepted. The field is optional in `INetworkConfig` for compatibility:
a network without it, and a custom network stored before it existed, gets 8
decimals. The default is applied once, when the record is built
(`createNetworkConfigSnapshot`), so every record the SDK returns carries an
`IResolvedNetworkConfig` with the value set, and readers take
`config.nativeTokenDecimals` directly. Records the SDK returns are copies with a
frozen `config`.

Inputs that take a record or a context from the caller
(`NetworkConfigProvider.set`, `ApiClientManager.applyNetwork`,
`StorageManager.saveCustomNetwork` / `updateCustomNetwork`,
`validateNetworkUniqueness`, `ApiWorker`, `DeployStatusPoller`) accept the
`INetworkRecordInput` / `INetworkContextInput` shapes, so code written against
the previous types still compiles. An object of the output types built by hand
(a test double, for example) must set `nativeTokenDecimals`.

`shardId` is an optional config field that pins the validator's signing shard.
It has no effect on network uniqueness or on reservation cleanup.

`NETWORK_CONNECTION_FIELDS` are the fields that decide where and how the SDK
talks to a node; `NETWORK_CONFIG_FIELDS` adds the precision and optional service
URLs. Network uniqueness compares the connection fields and precision. Clearing
reservations on an update looks at the connection fields only (see
`isNetworkConnectionChanged` in
[UTILS.md](UTILS.md#network-config-comparison)).

`INetworkContext` is a self-contained bundle of one network's identity, config,
transport clients, and node API adapter, built by
`ApiClientManager.createNetworkContext(networkId?)`. It exists so long-lived
consumers — most notably the `DeployStatusPoller` behind a reservation — keep
polling the network the operation started on even after the user switches the
active network. `TNetworkBusyListener` is the callback shape reported through
`Client.onNetworkBusyChanged`.

---

## NetworkConfigProvider (`src/domains/NetworkConfigProvider/index.ts`)

The in-memory network registry behind `ApiClientManager`. Holds every network as
an `INetworkRecord` keyed by `id`, distinguishes built-in (`isDefault`) from
custom entries, and validates endpoint URLs and the node API profile on write.

```ts
initialize(config: TNetworksConfig): void          // seed built-ins (isDefault: true)
restoreCustomNetworks(records: IPersistedNetworkRecord[]): void // re-add persisted custom entries

getAll(): INetworkRecord[]
get(id: NetworkId): INetworkRecord                  // @EnsureNetworkExist
getIds(): NetworkId[]

add(name: NetworkName, config: INetworkConfig): INetworkRecord // generates id, isDefault: false
set(record: INetworkRecordInput): void                         // insert or replace a prepared custom record
update(id: NetworkId, update: INetworkUpdate): void            // @EnsureNetworkNotDefault
remove(id: NetworkId): INetworkRecord                          // @EnsureNetworkNotDefault
isReady(): boolean
```

`set` is the write path used by `NetworkManager`: the record is built and
validated first by the network fabric (`createNetworkRecord` /
`createUpdatedNetworkRecord`, see [Fabrics](UTILS.md#fabrics)), persisted, and
only then applied here. `set` validates it once more (URLs, profile, decimals,
and name and config uniqueness against the other networks) and refuses built-in
records through `@EnsureNetworkRecordNotDefault`. It accepts a record without
`nativeTokenDecimals` and stores the resolved snapshot; uniqueness is checked on
that snapshot, so a missing precision and an explicit 8 are the same network.

`initialize`/`add` validate URLs with `validateUrl` over `NETWORK_URL_FIELDS`
(must be non-empty http/https for custom networks; built-in seed config may
contain empty placeholder URLs). Optional service URLs use the same validator
when provided, and cannot be empty even in a built-in seed config. The profile is
checked with `validateNodeApiProfile`,
throwing `Invalid nodeApiProfile: …` on an unknown value, and the precision with
`validateNativeTokenDecimals`. `update` validates whatever fields it receives; an
absent `nodeApiProfile` or `nativeTokenDecimals` keeps the stored one, so a
partial update never resets the profile or the precision. Omit a required
endpoint field to keep its stored URL. Explicitly setting a required endpoint
to `undefined` is rejected. Every record goes
through `createNetworkConfigSnapshot`, and `get` / `getAll` return copies.

`restoreCustomNetworks` checks the stored record shape, required HTTP(S)
endpoints, optional service URLs and shard ID, profile, and precision. Startup
skips malformed rows with a warning and leaves them in storage. Valid legacy
rows without `nativeTokenDecimals` get 8 decimals, and a legacy string name
can still be blank.

`update`/`remove` are guarded by `@EnsureNetworkNotDefault`, so built-in networks
cannot be modified or deleted.

---

## ApiClientManager (`src/domains/ApiClientManager/index.ts`)

Singleton that owns the transport clients (`ValidatorClient`, `ObserverClient`,
`IndexerClient`), the `NetworkConfigProvider` registry, the currently
selected network id and its `NetworkSession`. Switching a network rebuilds the
three clients from that network's URLs and starts a new `NetworkSession` over
them, so the data read from the previous network's node is dropped.

```ts
ApiClientManager.getInstance(): ApiClientManager
initialize(networksConfig: TNetworksConfig, customNetworks?: IPersistedNetworkRecord[], networkName?: NetworkName): void
switchNetwork(networkId: NetworkId): void
getValidatorClient(): ValidatorClient
getObserverClient(): ObserverClient
getIndexerClient(): IndexerClient
getClients(): IApiClients
getNetworkSession(): NetworkSession                         // node data of the selected network, see NetworkSession

// network registry
getCurrentNetworkId(): NetworkId
getCurrentNetwork(): INetworkRecord
getNetworkIds(): NetworkId[]
getNetworks(): INetworkRecord[]
getNetworksState(): INetworksState                          // list + selected network in one read
getNetwork(id: NetworkId): INetworkRecord
applyNetwork(record: INetworkRecordInput): void             // insert/replace a prepared record, re-switches if active
addNetwork(name: NetworkName, config: INetworkConfig): INetworkRecord
updateNetwork(id: NetworkId, update: INetworkUpdate): void  // re-switches clients if it's the active network
removeNetwork(id: NetworkId): void                          // falls back to the first network if the active one is removed

// busy state & per-network context
isNetworkBusy(networkId: NetworkId): boolean
runNetworkOperation<TResult>(operation: () => Promise<TResult>, options?: INetworkOperationOptions): Promise<TResult>
createNetworkContext(networkId?: NetworkId): INetworkContext // defaults to the active network

isReady(): boolean
close(): void
```

Accessors are guarded by `@EnsureApiClientManagerInitialized` /
`@EnsureApiClientManagerConfigured` decorators and throw when used before
`initialize()`. `initialize` is idempotent (a second call is a no-op).
Persistence of custom networks is orchestrated by `NetworkManager`, not here —
this manager only holds the live registry.

`runNetworkOperation` wraps one network-bound operation: it marks a network busy
in the `NetworkBusyRegistry`, reports the change through the optional listener,
runs the operation, and releases the mark in a `finally` — so a rejected
operation never leaves the network stuck.

```ts
interface INetworkOperationOptions {
    onBusyChanged?: TNetworkBusyListener;
    networkId?: NetworkId; // defaults to the active network
}
```

The listener used to be a positional argument; it is now one field of an options
object, alongside `networkId`. That second field is what lets an operation mark a
network other than the selected one: `Client.removeTransactionReservation` reads
the reservation's own `networkId` and marks _that_ network busy, so dropping a
reservation on an inactive network still blocks a concurrent switch or removal of
it. Callers that operate on the current network (`Client.transfer`,
`Client.deploy`, the reservation writes) omit the field.

While a network is busy, `switchNetwork`
(`@EnsureCurrentNetworkNotBusy`), `updateNetwork` and `removeNetwork`
(`@EnsureTargetNetworkNotBusy`) throw `NetworkBusyError` instead of rebuilding
clients under an in-flight deploy.

The reverse direction is guarded too. `runNetworkOperation` is decorated with
`@EnsureNetworkNotReconfiguring`: while `Client.updateNetwork` or
`Client.removeNetwork` holds the exclusive reservation scope of a network, a new
operation on that network throws `ReservationActionInProgressError` with the
action `NETWORK_CLEANUP` instead of starting.

`Client` writes networks through `NetworkManager` and `applyNetwork`, not through
`addNetwork` / `updateNetwork`: the record is prepared and stored first, then
applied, so a failed storage write never leaves the registry ahead of storage.
`addNetwork` and `updateNetwork` remain for direct callers of the manager.

`createNetworkContext` returns an `INetworkContext` pinned to one network id, so
a consumer holding it is unaffected by later network switches. Reservations use
it to watch each deploy on the network it was submitted to.

Services no longer reach for the per-client getters; they go through
`NodeApiAdapter`, which reads `getClients()` on every access. The three single
client getters remain part of the public surface but have no callers inside the
SDK or the playground.

---

## NetworkBusyRegistry (`src/domains/NetworkBusyRegistry/index.ts`)

Counts the operations in flight per network id. Owned by `ApiClientManager`.

```ts
acquire(networkId: NetworkId): void
release(networkId: NetworkId): void
isBusy(networkId: NetworkId): boolean
clear(): void
```

A counter rather than a boolean, so parallel transfers on the same network do not
release each other's mark; the entry is dropped once it reaches zero. Nothing
outside `ApiClientManager` mutates it — callers reach the state through
`Client.isNetworkBusy(networkId?)`, the `onNetworkBusyChanged` event, or the
`NetworkBusyError` raised by the busy guards.

---

## NetworkSession (`src/domains/NetworkSession/index.ts`)

Data of the selected network that only its node knows and that has to be
requested. `INetworkContext` is a snapshot of the network config with clients and
an adapter; `NetworkSession` holds what the node reported. One session is created
by `ApiClientManager.switchNetwork` (and so by `Client.setNetwork` and by an
update of the active network) over the `NodeApiAdapter` of that network, and is
dropped by the next switch or by `close()`.

```ts
interface INodePhloBounds {
    minPhloPrice: bigint;        // DEFAULT_PHLO_PRICE when the node reported none
    maxPhloLimit: bigint | null; // null when the node reported none
}

new NetworkSession(api: NodeApiAdapter, configuredShard?: string)
getSigningParameters(requestedShard?: string): Promise<INodePhloBounds & { shardId: string }>
getPhloBounds(): Promise<INodePhloBounds>   // reads the node status once, then returns the kept values
getMinPhloPrice(): Promise<bigint>          // getPhloBounds().minPhloPrice
getMaxPhloLimit(): Promise<bigint | null>   // getPhloBounds().maxPhloLimit
getKnownPhloBounds(): INodePhloBounds       // the kept values, without a request
getKnownMinPhloPrice(): bigint              // the kept value, DEFAULT_PHLO_PRICE before a successful read
```

`getPhloBounds` reads the validator's `GET /api/status`
(`NodeApiAdapter.getValidatorApiStatus()`) and takes two fields from it, each on
its own:

- `minPhloPrice`: a decimal string on `rust`, a number on `scala`, accepted when
  it is a positive uint256 (`isPhloPrice`).
- `maxPhloLimit`: the largest phlo limit the node accepts in a signed deploy
  (Rust nodes since node PR #1081), a decimal string or a number, accepted when
  it is a positive uint256. A missing or unusable value (`"0"`, `"2e7"`, `1.5`)
  leaves the maximum `null` and does not affect the minimum price.

The read is lazy. Creating a client or switching a network sends no request,
and concurrent first calls share one request. Fee lookups use the cached
values once a usable `minPhloPrice` has been read. Until then, they return
`DEFAULT_PHLO_PRICE` and the known maximum, and retry on the next call. On
`scala`, which reports neither field, the price stays `DEFAULT_PHLO_PRICE` and
no limit is checked.

`getSigningParameters` uses the same status request to look up the validator's
`shardId`. After a successful status response that omits the shard, signing
can reuse the same request or config fallback while the fee price is cached.
An unsuccessful status request leaves shard discovery eligible for retry. A
reported mismatch blocks signing until the validator reports the expected shard
or the session changes. Shard discovery can also refresh the available fee
bounds. Fee lookups keep their usual fallback values and ignore bounds from a
mismatched validator.

`TransactionService.signDeploy` receives the shard and both fee bounds from
`getSigningParameters`. `ReservationAdapter.transfer` / `deploy` check the
balance and reserve the budget calculated by the signing service. The minimum
is the default phlo price and the lower bound of an explicit one. The maximum is the upper
bound of an explicit phlo limit (`validatePhloSettings`), so a deploy the node
would refuse is rejected before anything is signed or reserved. An omitted limit
is `DEFAULT_PHLO_LIMIT`, or the maximum when it is lower (`createDeployPhlo`).
The signed values, the reservation and the balance check therefore agree.
`ReservationAdapter.getTransferGasReserve` is synchronous and uses
`getKnownPhloBounds()`. Services reach the session through
`NodeApiProvider.getNetworkSession()`, `Client.getMinPhloPrice()` and
`Client.getMaxPhloLimit()` through `ApiClientManager.getNetworkSession()`.

---

## NodeApiProfile (`src/domains/NodeApiProfile/index.ts`)

The discriminator that says which node implementation a network runs. Data only,
no runtime dependencies, so `@domains/Network` can reference it without pulling
in the adapter graph.

```ts
enum NodeApiProfile {
    SCALA = "scala", // legacy f1r3node
    RUST = "rust",   // new f1r3node, the API of node #881 and later
}

enum NodeApiProfileStability {
    STABLE = "stable",
    EXPERIMENTAL = "experimental",
}

const DEFAULT_NODE_API_PROFILE: NodeApiProfile;      // SCALA
const NODE_API_PROFILES: NodeApiProfile[];

interface INodeApiProfileDescriptor {
    profile: NodeApiProfile;
    label: string;
    description: string;
    stability: NodeApiProfileStability;
}

const NODE_API_PROFILE_DESCRIPTORS: Record<NodeApiProfile, INodeApiProfileDescriptor>;
```

The profile identifies the *implementation*, not its maturity: `STABLE` /
`EXPERIMENTAL` in the profile name would go stale the day Rust ships and would
leave no name for a third profile. Maturity is a descriptor attribute instead, and
the playground reads its select label and badge from there.

The `rust` profile targets the Rust node with the uint256 API of node #881 and
later: the phlo price is signed as a 32-byte uint256 field and sent as a decimal
string, amounts and balances come back as decimal strings, the latest block
number is read from `blockInfo.blockNumber`, and finalization from
`finalizationState`. A Rust node older than #881 is not supported by this
profile. The `scala` profile is unchanged.

`DEFAULT_NODE_API_PROFILE` is a UI default only — nothing in the domain
substitutes it. The playground uses it to preselect the profile in the add-network
form. Validation lives in `validateNodeApiProfile` (`src/utils/validators`) with
the narrowing guard `isNodeApiProfile` (`src/utils/guards`) on top of it.

---

## NodeApiAdapter (`src/domains/NodeApiAdapter/index.ts`, `NodeApiAdapter/Scala`, `NodeApiAdapter/Rust`)

Per-profile request router. It sits **above** `ApiClientManager` and **below**
`ApiServiceRegistry`: services call the adapter, the adapter picks the client, the
endpoint, and the request body. The abstract base holds the Scala behavior as its
default; a subclass overrides only what its node does differently.

```ts
abstract class NodeApiAdapter {
    constructor(clients: IApiClients)

    protected readonly clients: IApiClients
    abstract getProfile(): NodeApiProfile

    // protocol differences between profiles
    getMaxPhloPrice(): bigint                                    // base: MAX_CLASSIC_PHLO_PRICE
    toDeployPhloPrice(phloPrice: bigint): DeployData["phloPrice"] // base: Number(phloPrice)
    serializeDeployData(deployData: DeployData): Uint8Array      // base: classic protobuf (price in field 7)
    getTransferGasReserve(maxPhloCharge: bigint): bigint         // base: GasFee.MAX

    submitDeploy(deploy: SignedResult): Promise<unknown>
    exploreDeploy(term: string): Promise<unknown>
    getDeploy(deployHash: string): Promise<unknown>
    isDeployFinalized(deploy: IDeployInfo): boolean              // base: faultTolerance >= SCALA_FAULT_TOLERANCE_THRESHOLD
    getDeployStatus(deployHash: string): Promise<IDeployStatusResult> // base: observer only
    getBlock(blockHash: string): Promise<IBlockDto>
    getBlocks(params?: IGetBlocksParams): Promise<IBlockDto[]>
    getLatestBlockNumber(): Promise<number>                      // base: blockNumber of GET /api/blocks
    getValidatorStatus(): Promise<unknown>
    getValidatorApiStatus(): Promise<unknown>                    // GET /api/status of the validator, read by NetworkSession
    getTransactionHistory(address, publicKey, pagination?): Promise<TransactionHistoryQueryData>

    // override points
    protected getExploreDeployClient(): IExploratoryDeployClient // base: clients.observer
    protected buildExploreDeployBody(term: string): unknown      // base: the raw term
    protected getIncludedDeployStatus(deploy: IDeployInfo): IDeployStatusResult // base: FINALIZED or INCLUDED_IN_BLOCK by isDeployFinalized
}
```

`getDeployStatus` reads the deploy from the observer: no `blockHash` is
`DEPLOYING`, a deploy in a block is mapped by `getIncludedDeployStatus`, and a
failed request is `CHECK_ERROR` with a readable `errorMessage`.

The request members perform one request and return the node's response
untouched. Response interpretation stays in the services — `DeployService` reads
`expr` and extracts the deploy id, `AssetsService` parses `ExprInt` /
`ExprBigInt` / `ExprString` — except where the response shape itself differs
between profiles: the latest block number and deploy finalization are read by
the adapter.

The adapter holds the clients of the network it was built for and no other
network state.

The table below lists everything that differs between the two profiles. The
first nine rows are adapter members, so nothing above the adapter (`Client`,
`Wallet`, `ReservationAdapter`, `TransactionService`, `SignerService`, the
validators and fabrics) checks the profile for them. The last two are resolved
outside the adapter: the Rholang terms by `createDeployTermFactory` (see the Deploy section), which `AssetsService` and
`TransactionService` call with `getApi().getProfile()`, and the request headers
by `createApiClients` when the clients of a network are built.

| Difference | `scala` (base) | `rust` |
| --- | --- | --- |
| `getMaxPhloPrice()` | `Number.MAX_SAFE_INTEGER` | `MAX_UINT256` |
| `toDeployPhloPrice(price)` | number | decimal string |
| `serializeDeployData(data)` | `deployDataProtobufSerialize`: price as int64 in field 7 | `deployDataUint256ProtobufSerialize`: price as 32 bytes in field 15 |
| `getTransferGasReserve(maxPhloCharge)` | `GasFee.MAX` | `maxPhloCharge` (`phloLimit * phloPrice`) |
| `getLatestBlockNumber()` | `GET /api/blocks`, flat `blockNumber`; `INVALID_BLOCK_NUMBER` when missing | `GET /api/blocks/1?view=summary`, `blockInfo.blockNumber` checked by `validateBlockNumber`; throws when invalid |
| `isDeployFinalized(deploy)` | `faultTolerance >= 0.99` | `finalizationState === "Finalized"` |
| `getIncludedDeployStatus(deploy)` (status of a deploy in a block) | `FINALIZED` or `INCLUDED_IN_BLOCK` | by `finalizationState`: `Finalized` is `FINALIZED`, `Failed` is `FAILED`, `Expired` is `EXPIRED`, anything else `INCLUDED_IN_BLOCK` |
| `getDeployStatus(deployHash)` | observer only | validator verdict and observer status requested in parallel, see below |
| `buildExploreDeployBody(term)` (exploratory deploy request body) | the raw Rholang term | `{ term }` (`SimpleExploreDeployRequest`) |
| Rholang terms for the balance check and the transfer (`createDeployTermFactory`) | `createCheckBalanceDeploy` / `createTransferDeploy`: `rho:rchain:asiVault`, `rho:rchain:deployerId` | `createRustCheckBalanceDeploy` / `createRustTransferDeploy`: `rho:vault:system`, `rho:system:deployerId`; amount up to `MAX_UINT256`, BigInt literal above `MAX_INT64` |
| Validator and observer request headers (`createApiClients`) | timeout only | `Content-Type: application/json` and timeout |

`TransactionService.signDeploy` takes the price bound, the signed price format
and the signing bytes from the adapter of the current network, and
`ReservationAdapter` takes the transfer gas reserve from it. The default price
is the node minimum from `NetworkSession`, and an explicit phlo limit is bounded
by the node maximum from the same session when the node reports one (Rust nodes
since node PR #1081; `scala` reports none). On `rust` the gas a
transfer reserves equals the budget it is signed with (`phloLimit * phloPrice`,
`500000 * minimum phlo price` by default: 500000 with a minimum of 1,
`5 * 10^16` on Testnet with `10^11`). On `scala` it does not: a default transfer
is signed with a budget of `500000 * minimum phlo price` but reserves
`GasFee.MAX` (250000), as before.

`RustNodeApiAdapter` reads the latest block through the path with a depth
(`/api/blocks/1`), because the Testnet gateway does not serve `/api/blocks`
without one; the result is the same block on the other Rust networks. A missing
or malformed `blockInfo.blockNumber` (including the flat Scala shape) is a
validation error, which `BlockService.getLatestBlockNumber` turns into
`INVALID_BLOCK_NUMBER`.

Rust deploy finalization follows the node's deploy lifecycle,
`DeployFinalizationState` (`Finalized`, `Failed`, `Pending`, `Expired`, exported
from the Rust adapter module only). A Rust node with the #881 API reports no
`faultTolerance`, and its `isFinalized` flag describes the **block**: a deploy
whose block is finalized may still be `Pending`, or `Failed` after a merge.
Only `Finalized` confirms a deploy; `Failed` and `Expired` in a block are
verdicts that end the watch with `DeployVerdictError`.

`RustNodeApiAdapter.getDeployStatus` asks two sources at once: the observer
status above and the validator verdict
(`ValidatorClient.getDeployFinalizationStatus`, bounded by
`DEPLOY_VERDICT_REQUEST_TIMEOUT`, 2 s, or the client's shorter timeout). It
resolves with whichever answer is terminal first: an observer `FINALIZED`,
`EXPIRED` or `FAILED`, or a validator `Rejected` or `Expired`
(with the validator's `detail` when it sent one). Otherwise it waits for both
and returns the observer status. The validator alone never confirms a deploy:
`Finalized` is confirmed by the observer, and a validator `Failed` is ignored
until the observer reports it, so the observer decides on execution. A failed
or malformed validator answer is ignored as well.

Repeated Rust watches use the shared [DeployStatusPoller](SERVICES.md#deploystatuspoller-srcservicesdeploystatuspollerindexts)
schedule. A terminal observer confirmation on that monitor requires a block
hash. The `onSnapshot` callback exposes the hash when available.

Before a deploy is included, the observer answers HTTP 404 with
`{ "error": "deploy_not_found" }`. On the `rust` profile that response is the
normal waiting state and reports `DEPLOYING`; any other observer request error
(including a 404 with another code) still reports `CHECK_ERROR` with the
request message. The `scala` profile keeps reporting every observer request
error, `deploy_not_found` included, as `CHECK_ERROR`.

`ScalaNodeApiAdapter` is `getProfile()` and nothing else — the base *is* the Scala
behavior. `RustNodeApiAdapter` overrides the profile, the protocol members
above, finalization, the deploy status, the latest block number, and the
exploratory-deploy body shape (`{ term }`, the node's `SimpleExploreDeployRequest`). The adapter does
not set headers: `createApiClients` (`src/fabrics/apiClients.ts`) adds
`Content-Type: application/json` to the validator and observer clients of a
`rust` network only.

Subclasses are not re-exported from the barrel, following `Signer/HD` and
`Signer/PK`; instances come from `createNodeApiAdapter`
(`src/fabrics/nodeApiAdapter.ts`), whose `switch` has no `default` clause so
a new profile fails to compile until it is handled.

Adding a profile costs one entry in the enum, one descriptor, one `case`, and one
subclass. Nothing in the service layer changes.

---

## NodeApiProvider (`src/domains/NodeApiProvider/index.ts`)

Singleton that resolves the adapter for the active network.

```ts
NodeApiProvider.getInstance(apiClientManager?: ApiClientManager): NodeApiProvider
getApi(): NodeApiAdapter
getNetworkSession(): NetworkSession // apiClientManager.getNetworkSession(), the session of the active network
```

`getApi()` reads `apiClientManager.getCurrentNetwork().config.nodeApiProfile` on
every call and builds a fresh adapter over the current clients
(`createNodeApiAdapter(profile, apiClientManager.getClients())`), so services see
the right adapter immediately after `switchNetwork`. Adapters are cheap and hold
no state beyond the clients, so nothing is cached. Services hold the provider and
resolve per call through a private getter:

```ts
private get api(): NodeApiAdapter {
    return this.nodeApiProvider.getApi();
}
```

A caller that needs the adapter of the current network for a whole operation
(`TransactionService.signDeploy`, `ReservationAdapter.transfer` / `deploy`)
resolves it once at the start and keeps it, so the price bound, the signed price
format and the reserve come from the same profile. The same callers take the
minimum phlo price and the maximum phlo limit from `getNetworkSession()`
(`getPhloBounds()`); unlike the adapter, the session is not rebuilt per call but
lives until the next `switchNetwork`, which is what keeps the node status read
once per network.

---

## ApiWorker (`src/domains/ApiWorker/index.ts`)

Abstract base for anything that must stay bound to one network for its whole
lifetime instead of following the active one.

```ts
constructor(networkContext: INetworkContextInput) // accepts a context without nativeTokenDecimals

getApi(): NodeApiAdapter
getNetworkId(): NetworkId
getNodeApiProfile(): NodeApiProfile
```

`DeployStatusPoller` is the current implementation: a reservation created on one
network keeps polling that network's node after the user switches away, because
its poller holds the `INetworkContext` it was built with.

---

## ApiServiceRegistry (`src/domains/ApiServiceRegistry/index.ts`)

Singleton composition root for the service layer. Instantiates core services
(`deploy`, `blocks`, `accountData`) and composite services (`assets`,
`transactions`, `poller`) over an `ApiClientManager`.

```ts
ApiServiceRegistry.getInstance(apiClientManager?: ApiClientManager): ApiServiceRegistry

// public readonly fields:
deploy: DeployService
blocks: BlockService
accountData: AccountDataService
assets: AssetsService
transactions: TransactionService
poller: DeployStatusPoller
```

It resolves `NodeApiProvider.getInstance(apiClientManager)` once and hands that
provider to every service that talks to a node. The registry is built one time
per session, so it deliberately passes the *provider* rather than a resolved
adapter — a resolved adapter would freeze the profile of whichever network was
active at construction time and survive `switchNetwork` unchanged.

---

## ValidatorClient / ObserverClient / IndexerClient

HTTP/GraphQL transport clients selected per network by `ApiClientManager`.

Both base clients install the same Axios `transformResponse`:
`HttpResponseParser.parseWithBigIntegersAsStrings`. Chain amounts routinely
exceed `Number.MAX_SAFE_INTEGER`, and Axios' default `JSON.parse` would round
them off before any SDK code sees the response. The parser quotes unsafe integer
literals so they survive as strings and can be converted to `BigInt` losslessly.
Scala and Rust exploratory deploys use `parseExploratoryDeployResponse`, which
also preserves non-canonical integer tokens in balance expressions so they can be
rejected. See
[HttpResponseParser](SERVICES.md#httpresponseparser-srcserviceshttpresponseparserindexts).

### BaseHttpClient (`src/domains/BaseHttpClient/index.ts`)

Abstract Axios wrapper; exposes protected `get`/`post` returning `response.data`.

```ts
new BaseHttpClient(config: TAxiosClientConfig) // { baseUrl, axiosConfig? }
```

### BaseGraphQLClient (`src/domains/BaseGraphQLClient/index.ts`)

Axios-based GraphQL client. `query` POSTs `{ query, variables }` and throws on a
non-empty `errors` array.

```ts
new BaseGraphQLClient(config: TAxiosClientConfig)
query<T>(query: string, variables?: Record<string, unknown>): Promise<T>
```

A GraphQL error array is no longer stringified into the message. Each entry is
read through `getErrorMessage`, the readable reasons are joined, and the result
is thrown as `ApiRequestError` with `source: ApiSource.GRAPHQL`, so a caller
branches on `code` and reads `reason` instead of parsing JSON out of a message.

### ValidatorClient (`src/domains/ValidatorClient/index.ts`)

```ts
submitDeploy(deploy): Promise<any>              // POST /api/deploy
submitExploratoryDeploy(body: unknown): Promise<any> // POST /api/explore-deploy
getDeployFinalizationStatus(deploySignature: string): Promise<unknown> // GET /api/deploy-finalization-status/:signature
getStatus(): Promise<any>                       // GET  /status
getApiStatus(): Promise<unknown>                // GET  /api/status (carries minPhloPrice)
```

`getDeployFinalizationStatus` asks the validator for its verdict on a deploy
(`state` and an optional `detail`). Only the Rust node serves it, so only
`RustNodeApiAdapter` calls it. The request timeout is
`DEPLOY_VERDICT_REQUEST_TIMEOUT` (2 s), or the client's own timeout when that
is shorter, so a slow validator cannot hold up a status poll.

### ObserverClient (`src/domains/ObserverClient/index.ts`)

```ts
getDeploy(deployHash): Promise<any>         // GET /api/deploy/:hash
getBlock(blockHash): Promise<IBlockDto>     // GET /api/block/:hash
getBlocks(params?: IGetBlocksParams): Promise<IBlockDto[]> // GET /api/blocks, or /api/blocks/{depth}
submitExploratoryDeploy(body: unknown): Promise<any> // POST /api/explore-deploy
getDataAtNameByBlockHash(body: unknown, options?: IReadOptions & { signal?: AbortSignal }): Promise<unknown>
```

`getDataAtNameByBlockHash` uses the shared read limiter for Rust
`POST /api/data-at-name-by-block-hash`. For validator operations,
`IDataAtNameByBlockHashBody` is `{ name: { UnforgDeploy: { data: deployId } }, blockHash }`.

```ts
interface IGetBlocksParams {
    start?: number;
    end?: number;
    depth?: number;          // appended as a path segment: /api/blocks/{depth}
    view?: TBlocksView;      // "summary" | "full", sent as the view query parameter
}

interface IBalanceResponse {
    balance: number | string; // the Rust node returns a decimal string
}
```

`IBlockDto = { blockInfo: string; blockNumber: number }` describes the Scala
response. The Rust node returns `blockInfo` as an object with the number in
`blockInfo.blockNumber`; `getBlocks` keeps its declared type for compatibility
(`TODO(next-major)`: type the response for both profiles), and
`RustNodeApiAdapter` reads the Rust shape through guards. Without `depth`,
`getBlocks` requests `/api/blocks` exactly as before; the Testnet gateway answers
that path without a depth with 404, so a direct `getBlocks()` /
`BlockService.getLatestBlock()` call fails there.

Both `submitExploratoryDeploy` methods take an already-built request body. The
clients do not know that one profile sends a raw term string and another sends
`{ term }` — that decision belongs to `NodeApiAdapter`.

### IndexerClient (`src/domains/IndexerClient/index.ts`)

GraphQL client for transaction history.

```ts
getTransactionHistory(address: string, publicKey: string, pagination?: Pagination): Promise<TransactionHistoryQueryData>
```

`publicKey` matches the account's **deployments** while `address` matches its
**transfers**; the query and the mapping of both collections belong to
[GraphqlParser](SERVICES.md#graphqlparser-srcservicesgraphqlparser), which is
also where the paging limitation of that query is documented.

---

## Transaction (`src/domains/Transaction/index.ts`)

Read model for indexed transactions and the reservation record shape.

```ts
interface Transaction {
    id: string;
    timestamp: Date;
    type: TransactionType;      // "send" | "receive" | "deploy"
    from: string;
    to?: string;
    amount?: string;
    deployId?: string;
    blockHash?: string;
    gasCost?: string;
    status: TransactionStatus;  // "pending" | "completed" | "failed"
    contractCode?: string;
    networkId: NetworkId;
    detectedBy?: TransactionDetectedBy; // "balance_change" | "manual" | "auto"
    nativeTokenDecimals?: number;       // set on pending rows: the reservation's precision
}
```

`amount` and `gasCost` are display strings in ASI, not atomic units. A pending
row carries the `nativeTokenDecimals` of its reservation; an executed row has
none, and its precision is that of its network. Executed amounts are passed on
as the indexer returns them: a decimal string is kept as is (the Testnet indexer
returns `amount_asi` with 77 fractional digits; trim it for display with
`fromAtomicAmount(toExactAtomicAmount(amount, decimals), decimals)`, and show
the original string when that throws, for example on a nonzero digit beyond the
network's decimals), and a
JSON number from the DevNet indexer is turned into a string only when it is
finite and within the safe range (`TODO`: accept strings only once that indexer
stops returning numbers).

The four unions are derived from exported `as const` tuples rather than written
out twice, so a runtime guard can check a value against the same source the type
comes from:

```ts
const TRANSACTION_STATUSES = ["pending", "completed", "failed"] as const;
const TRANSACTION_TYPES = ["send", "receive", "deploy"] as const;
const TRANSACTION_DETECTED_BY_TYPES = ["balance_change", "manual", "auto"] as const;
const TRANSACTION_RESERVATION_KINDS = ["transfer", "deploy"] as const;

type TransactionStatus = (typeof TRANSACTION_STATUSES)[number];
type TransactionType = (typeof TRANSACTION_TYPES)[number];
type TransactionDetectedBy = (typeof TRANSACTION_DETECTED_BY_TYPES)[number];
type TransactionReservationKind = (typeof TRANSACTION_RESERVATION_KINDS)[number];
```

`Transaction.note` is gone. It was never filled by any code path and it was
carried into the transactions CSV export, so the column is gone from
`TRANSACTIONS_CSV_HEADERS` too.

```ts
interface ITransactionReservationDetails {
    deployId: string;
    timestamp: Date;
    from: string;
    to?: string;
    amount?: string;
    gasCost?: string;
    contractCode?: string;
}

interface ITransactionReservationPrivateData {
    nativeTokenDecimals?: number; // absent in reservations stored before the field existed
    accountId: string;
    pendingAmount: string;
    expirationTime: number;
    kind: TransactionReservationKind;
    details: ITransactionReservationDetails;
}

interface ITransactionReservationInput
    extends ITransactionReservationPrivateData, ITableRecord {
    networkId: NetworkId; // accepted by the ReservationAdapter constructor; TODO(next-major): remove
}

interface ITransactionReservation extends ITransactionReservationInput {
    nativeTokenDecimals: number; // always set on a reservation the SDK returns
}
```

Every reservation carries the precision of the network it was created on,
`nativeTokenDecimals`; `details.amount` and `details.gasCost` are formatted with
it. A reservation stored before the field existed is restored with 8 decimals,
the precision every network had then. Inputs (`ReservationAdapter` constructor,
`add`, `update`, `validateReservationUpdateTarget`) accept a reservation or
payload without it and fill it from the reservation's network; a hand-built
`ITransactionReservation` must set it.

A reservation no longer embeds a whole `Transaction`. It used to, and that baked
the **sender's perspective** into stored data: `type: "send"` and
`status: "pending"` were frozen at write time, which made the same record
unusable for the recipient account. What is stored now is the perspective-free
part — who sent it, to whom, how much, and what it cost — under `details`, plus a
`kind` saying whether it stands for a transfer or a deploy.
`TransactionReservationFabric.toPendingTransaction(reservation, viewerAddress)`
renders a `Transaction` from it for one specific reader, deciding `send` versus
`receive` from that reader's address. `status` and `detectedBy` are constants of
the rendering, not stored fields.

`pendingAmount` stays in atomic units (it is the balance-lock semantics), while
`details.amount` and `details.gasCost` stay in display units so a rendered
pending row matches the indexed rows next to it. The whole payload is stored
**encrypted at rest** with the signer's data key, so reading it requires an
active session or an explicit password.

Storage needs a serializable payload, so what is actually written is
`ISerializedTransactionReservationPrivateData`, whose `details` is a
`TSerializedTransactionReservationDetails` — the same shape with `timestamp` as
an ISO string instead of a `Date`. `TransactionReservationFabric.toPrivateData`
produces it and `fromStorage` parses the timestamp back into a `Date`, so no
consumer ever meets a string `timestamp`.

Decrypting is not trusting: what comes back out of the vault is validated against
`isSerializedReservationPrivateData` before it is used, so a record that decrypts
into the wrong shape is rejected (`CorruptedDataError`) rather than rebuilt into
a malformed reservation. See
[Guards](UTILS.md#guards-srcutilsguardsindexts).

---

## ReservationAdapter (`src/domains/ReservationAdapter/index.ts`)

Bridges a wallet to the encrypted reservation store and the in-memory
`TransactionReservationsManager`. Reservations represent funds temporarily locked
by a pending transfer or deploy, so the _available_ balance excludes them, and
they double as the only local source of pending transactions.

```ts
ReservationAdapter.create(wallet, passwordProvider?, options?: IReservationAdapterOptions): Promise<ReservationAdapter>

getBalance(account: Account): Promise<IBalanceData> // total minus the current network's reservations
getReservations(): ITransactionReservation[]
getReservation(id: string): ITransactionReservation   // throws when unknown
getOutgoingPendingTransactions(account: Account): Transaction[]
removeNetworkReservations(networkId: NetworkId): Promise<void>
validateSufficientBalance(account: Account, amount: bigint): Promise<boolean>

// externally submitted deploys
add(wallet: Wallet, payload: TCreateTransactionReservationPayload, passwordProvider?): Promise<ITransactionReservation>
update(wallet: Wallet, reservationId: string, payload: TCreateTransactionReservationPayload, passwordProvider?): Promise<ITransactionReservation>
remove(id: string): Promise<ITransactionReservation>

// deploys submitted by the SDK
transfer(wallet: Wallet, accountId: string, details: ITransferDetails, passwordProvider?: SecretsProvider): Promise<IReservedOperationResult>
deploy(wallet: Wallet, accountId: string, details: TDeployDetails, passwordProvider?: SecretsProvider): Promise<IReservedOperationResult>
deployValidator(wallet: Wallet, accountId: string, details: TValidatorDeployDetails, passwordProvider?: SecretsProvider): Promise<IValidatorOperationResult>
dispose(): void

// the transfer gas reserve of the current network
ReservationAdapter.getTransferGasReserve(phlo?: Pick<TDeployDetails, "phloLimit" | "phloPrice">): bigint
```

`getTransferGasReserve` validates the phlo settings against the price bound of
the current network's adapter and the minimum phlo price and maximum phlo limit
already read by the network's `NetworkSession` (`getKnownPhloBounds()`), resolves
them with the defaults (`createDeployPhlo`: the price defaults to that minimum,
the limit to `DEFAULT_PHLO_LIMIT` or the maximum when it is lower), and returns
`NodeApiAdapter.getTransferGasReserve` for the
maximum phlo charge: `GasFee.MAX` on `scala`, `phloLimit * phloPrice` on `rust`.
Invalid phlo settings throw with the prefix
`ReservationAdapter.getTransferGasReserve`. `Client.getTransferGasReserve()`
calls it with the defaults, which is what `Client.transfer` signs with.

`transfer`, `deploy` and `deployValidator` take the target `accountId` next to
the wallet. `add` and `update` read it from `payload.account`.
All five run their body inside `wallet.runAccountOperation`,
so the account is marked busy for the whole reservation action, not just for the
signing step inside it.

`pendingAmount` already carries the whole locked cost — `amount` plus the
transfer gas reserve of the network for a transfer (`GasFee.MAX` on `scala`,
`phloLimit * phloPrice` on `rust`), the signed budget for an ordinary deploy or
withdrawal, and the stake plus that budget for a [validator bond](#validator-operations).
The available balance subtracts each reservation once. `transfer` and
`deploy` copy `details` when the operation starts. `TransactionService` resolves
the shard and fee bounds through `NetworkSession.getSigningParameters()` and
calculates the maximum charge from the values it will sign. The reservation
adapter uses that charge for the balance check before signing and for the
reservation. Each reservation carries the precision of the selected network.

`getPendingTransactions(accountId?)` is gone. It rendered stored reservations as
transactions directly, which only worked for the sender; it is replaced by
`getOutgoingPendingTransactions(account)`, which takes the whole account because
the account's address is what decides the rendered row. The incoming half is
assembled one level up, in `ReservationAdapterManager`, which can see every open
wallet's adapter.

`validateSufficientBalance` returns `true` when `remote - reserved >= 0`. It used
to require a strictly positive remainder, which made a reservation for the full
available balance fail for no reason.

Every mutation — `add`, `update`, `remove`, `transfer`, `deploy` — runs inside
`ReservationOperationGuardService.runReservationAction`, keyed by account and
network (plus deploy id or reservation id where one applies). A second concurrent
action on the same key is rejected with `ReservationActionInProgressError`, so
two parallel transfers cannot both pass the balance check against the same funds.
`add` and `update` additionally validate their payload before taking the guard
and reject a duplicate `deployId` on the same network. `update` also refuses to
move a reservation to another account or network
(`validateReservationUpdateTarget`). A payload without `nativeTokenDecimals`
gets the precision of its `networkId` before validation (`TODO(next-major)`:
required in the payload); an update rebuilds the reservation with the precision
of its network, so a reservation created before a precision change can still be
updated.

Both reading and writing reservations need the signer's data key, resolved
through `Signer.resolveDataKey(passwordProvider?)`: an active session covers it,
otherwise the optional `passwordProvider` does. `create` loads every stored
reservation of this wallet regardless of network, deleting the expired ones and
the ones pointing at a network the client no longer knows, and rebuilding the
rest through `TransactionReservationFabric.fromStorage`. A record that fails to
decrypt, or that decrypts into something that is not a reservation, rejects the
whole `create` call with `CorruptedDataError` rather than being skipped — a vault
that cannot be read in full is not a vault with fewer reservations in it.
Reserved amounts are keyed by `accountId` and network id. `transfer`, `deploy` and `deployValidator`
run in this order:

1. validate the balance;
2. **sign** the deploy without submitting it (`Wallet.signTransfer` /
   `Wallet.signDeploy`, forwarding the optional `passwordProvider`); the
   signature becomes the `deployId`;
3. build the reservation through `TransactionReservationFabric.createTransfer`
   or `createDeploy` and **persist** it encrypted (expiring after
   `RESERVATION_EXPIRATION_TIME` on `scala` and
   `DEPLOY_PENDING_EXPIRATION_TIME` on `rust`, so a queued deploy is not
   released while the node can still include it);
4. **submit** the signed deploy, refusing with `DomainClosedError` if the
   adapter was closed meanwhile (`@EnsureReservationsManagerActive`);
5. on success, track the reservation until confirmation, a verdict or expiry.

When step 4 fails, `settleFailedSubmission` decides what to keep: a
`DeploySubmissionRejectedError` (the node refused the deploy, including every
`DeployRefusalError` subclass) or a `DomainClosedError` (nothing was sent)
deletes the stored record; any other error, `DeploySubmissionUnknownError`
included, keeps the reservation in memory and storage, because the deploy may
still land. A failed delete is only logged, so the original error is rethrown
either way. The adapter does not resend a refused deploy. See the submission
table under [Client](#client-srcdomainsclientindexts).

Each result includes the `deployId` plus a `subscribe` that
attaches deploy-watch callbacks to that reservation's poller. Apart from a refused
or cancelled submission, only confirmation, a verdict (`Rejected`, `Expired`,
`Failed`) and expiry delete the stored record — a watch timeout or a polling
error leaves the reservation to its expiration timer, so memory and storage
never disagree. On the `rust` profile the poller's timeout is the reservation's
remaining lifetime, so a deploy that keeps answering `Deploying` or `Pending`
is watched until its reservation expires.

`IReservationAdapterOptions` (accepted by the constructor and by `create`)
extends `ITransactionReservationsManagerOptions` with
`onReleaseFailed(reservation, error)`. The adapter wraps `onConfirmed`,
`onExpired` and `onReleased(reservation, verdict)`: it deletes the stored record
first and calls the consumer's callback only after the delete succeeded. When
the delete fails, it logs the error and calls `onReleaseFailed` instead; the
reservation is already gone from memory, and the stored record is restored by
the next `create` and released again by its watch or its expiry. A consumer callback that throws or rejects is logged and
does not affect the release. Implements `IDisposable`, so it is owned by
`ReservationAdapterManager` (a `DisposableItemManager`); `dispose()` closes its
reservations manager, which is what turns a later submission into a
`DomainClosedError`.

Steps 3 to 4 are tracked per signer by a shared `KeyedLifecycleGuardService`.
`create` drains that signer's submissions (bounded by
`SUBMISSION_SETTLE_TIMEOUT_MS`) before it reads storage, so a reopened wallet
restores the reservations as the submissions left them; if one is still running
after the timeout, `create` throws `WalletActionInProgressError` with the action
`SUBMIT_DEPLOY`.

One adapter holds the reservations of every network at once, so the reads narrow
to the current network id: `getReservations`, `getOutgoingPendingTransactions`,
and the reserved amount behind `getBalance`. `removeNetworkReservations` drops
the reservations of a removed network from memory and storage in one pass.
`Client.getTransactionsHistory` narrows once more through
`TransactionsHistoryAggregator`, which drops pending rows belonging to another
network before merging or paginating them.

Reservation shaping (`ITransactionReservation` from a fresh transfer or from a
storage record plus its decrypted private data, and back into the serialized
private data written to storage) lives in `TransactionReservationFabric`
(`src/fabrics/transactionReservation.ts`), so the adapter never assembles the
record shape inline.

---

## Deploy (`src/domains/Deploy/index.ts`, `Deploy/factory`)

Deploy data structure and RhoLang code generators.

```ts
type PhloPrice = number | string | bigint; // accepted wherever a phlo price is passed in

interface DeployData {
    term: string;
    phloLimit: number;
    phloPrice: number | string; // number on scala, decimal string on rust
    validAfterBlockNumber: number;
    timestamp: number;
    shardId?: string;
}
```

`DeployData` is what is signed and submitted, so `phloPrice` has the form the
node of the profile expects: the Rust node with the #881 API takes the price as
a decimal string of up to 256 bits, the Scala node a JSON number.

Deploy status and the node's refusal vocabulary also live here:

```ts
enum DeployStatus {
    DEPLOYING = "Deploying",
    INCLUDED_IN_BLOCK = "IncludedInBlock",
    FINALIZED = "Finalized",
    CHECK_ERROR = "CheckingError",
    REJECTED = "Rejected",
    EXPIRED = "Expired",
    FAILED = "Failed",
}

DEPLOY_VERDICT_STATUSES    // REJECTED, EXPIRED, FAILED; type DeployVerdictStatus
DEPLOY_ADMISSION_CODES     // "deploy_pool_busy", "deploy_admission_busy"; type DeployAdmissionCode
DEPLOY_REJECTION_CODES     // "deploy_too_large", "deploy_expired", "invalid_deploy_window", "validator_not_bonded"; type DeployRejectionCode
DEPLOY_REJECTION_STATUSES  // the HTTP status each rejection code comes with: 413, 400, 400, 503
DEPLOY_QUEUE_REFUSAL_CODES // "deploy_queue_full", "node_unavailable", "deploy_queue_stopped"; type DeployQueueRefusalCode
DEPLOY_QUEUE_CAUSES        // "validator", "validator_idle", "shard", "storage", "deployer_share"; type DeployQueueCause
DUPLICATE_DEPLOY_CODE      // "duplicate_deploy"
```

`IDeployStatusResult` reports `{ status: DeployVerdictStatus; detail?: string }`
for terminal failures and `{ status: CHECK_ERROR; errorMessage }` for read errors.
A Rust `FINALIZED` status can include `executionFailed: true` when the observer
reports an execution error, or `executionUnavailable: true` when the block
or execution metadata cannot establish an outcome. The codes are the `error` values of the
node's response body; `DeployService` maps them to the error classes described
under [CustomError](#customerror-srcdomainscustomerrorindexts), and the guards
`isDeployAdmissionCode`, `isDeployRejectionCode`, `isDeployQueueRefusalCode`,
`isDeployQueueCause`, `isDeployVerdictStatus` and `isDeployTerminalStatus`
narrow them.

Factory helpers (`Deploy/factory/index.ts`) — the Scala-profile terms, plus the
shared escaper and the contract both profiles implement:

```ts
interface IDeployTermFactory {
    createCheckBalanceDeploy(address: Address): string;
    createTransferDeploy(fromAddress: Address, toAddress: Address, amount: bigint): string;
}

escapeRholangString(value: string): string
createCheckBalanceDeploy(address: Address): string
createTransferDeploy(fromAddress: Address, toAddress: Address, amount: bigint): string // throws if amount <= 0
```

`Deploy/factory/rust.ts` provides `createRustCheckBalanceDeploy` and
`createRustTransferDeploy`, which address the `rho:vault:system` registry and
`rho:system:deployerId` instead of `rho:rchain:asiVault` and
`rho:rchain:deployerId`. `createRustTransferDeploy` accepts an amount up to
`MAX_UINT256` ("Transfer amount exceeds uint256" above it) and writes an amount
above `MAX_INT64` as a Rholang BigInt literal (`123n`), which the Rust node
needs for values outside int64.

The package exports the Rust-only `createRustBondDeploy(stake: bigint)` and
`createRustWithdrawDeploy()` separately from `IDeployTermFactory`. Both write
the contract response to the deploy's own channel. See
[validator operations](#validator-operations) for the reservation rules.

`createDeployTermFactory(profile)`
(`src/fabrics/deployTermFactory.ts`) selects between the two sets. It
returns module-level constant tables of function references, so there is nothing
to allocate or cache, and its `switch` has no `default` clause for the same
exhaustiveness reason as the adapter fabric. `AssetsService` and
`TransactionService` resolve it per call through `getApi().getProfile()`:

```ts
private get terms(): IDeployTermFactory {
    return createDeployTermFactory(this.nodeApiProvider.getApi().getProfile());
}
```

Note that the terms are keyed off `nodeApiProfile` today, but they are really a
property of the chain, not of the node binary: they encode which vault contract is
deployed in the registry. The two axes happen to coincide right now. If an
ASI-vault chain ever runs on a Rust node, change what feeds
`createDeployTermFactory` (a dedicated config field, say) — the transport adapters
stay untouched. That separation is why term selection lives here and not on
`NodeApiAdapter`.

---

## BinaryWriter (`src/domains/BinaryWriter/index.ts`)

Minimal protobuf-style writer used by deploy signing serialization.

```ts
writeString(fieldNumber: number, value: string): void
writeBytes(fieldNumber: number, value: Uint8Array): void // length-delimited bytes (the uint256 price field)
writeInt64(fieldNumber: number, value: number): void
getResultBuffer(): Uint8Array
```

Empty/zero values are skipped (protobuf default-value semantics).

`writeInt64` throws `RangeError` ("Integer field must be a safe integer") for a
value that is not a safe integer: a fraction, `NaN`, `undefined`, or anything
beyond `Number.MAX_SAFE_INTEGER`. Such values used to produce bytes that did not
match the deploy JSON, so the node refused the signature, or were silently
skipped. Through the SDK only safe integers reach it. A negative value is written
as its 64-bit two's complement in 10 bytes, as protobuf requires; it used to be a
single invalid byte. This matters for `validAfterBlockNumber = -1` (a chain whose
latest block is 0): the bytes and the signature of such a deploy differ from what
earlier versions produced, and only now does the node accept it. For every other
value the classic serialization is byte for byte unchanged.

`writeString` and `writeBytes` copy the bytes one by one instead of spreading
them into `push`, so a large value cannot overflow the call stack and leave a
half-written field behind.

---

## Storage layer

The SDK persists data through a small table abstraction with two backends chosen
automatically by environment.

### TableService (`src/domains/TableService/index.ts`)

```ts
interface ITableRecord { id: string; [key: string]: any }

interface ITableService<T extends ITableRecord> {
    init(): Promise<any>;
    isInitialized(): boolean;
    createTable(tableName: string, keyPath?: string): Promise<void>;
    tableExists(tableName: string): Promise<boolean>;
    getTableNames(): Promise<string[]>;
    insert / insertMany / getById / getAll / update / delete / deleteMany / clearTable / dropTable;
    close(): Promise<void>;
}
```

`getTableNames` exists for the migration runner: taking a backup and undoing a
failed migration both require knowing which tables existed beforehand, which no
single-table API can answer. `BrowserStorage` reads the `IndexedDB` object-store
names, `NodeStorage` reads its table index key.

### BrowserStorage (`src/domains/BrowserStorage/index.ts`)

`IndexedDB`-backed `ITableService`. `getInstance(name?)` caches one driver per
database name and defaults to `AppDatabase`. Records are stamped with
`createdAt` / `updatedAt`. Table create/drop bump the DB version.
Guarded by `@EnsureDatabaseInitialized` / `@EnsureTableExists` decorators.

Every `IndexedDB` failure surfaces as `StorageOperationError` with the
`StorageOperation` that failed, the database or table it was aimed at, and the
reason the request reported. This includes an aborted transaction, which used to
throw a bare `Transaction aborted` with no indication of which table or why.

### NodeStorage (`src/domains/NodeStorage/index.ts`)

`node-persist`-backed `ITableService` for non-browser environments.
`getInstance(storageDir?)` caches one driver per resolved directory and defaults
to `DEFAULT_NODE_STORAGE_DIR` (`./storage`). Directory-level locking
coordinates storage operations across processes. Table reads and updates use
shared and exclusive locks for the same table key, respectively.

### storageFabric (`src/fabrics/storage.ts`)

Returns the right backend for the current environment.

```ts
storageFabric(options?: IStorageFabricOptions): ITableService<ITableRecord>
// Browser: BrowserStorage.getInstance(options?.browserStorageName)
// Node.js: NodeStorage.getInstance(options?.nodeStorageDir)
```

### Repositories

Each repository is a singleton over a named table, with `initialize()` /
`ensureInitialized()` and typed CRUD. `BaseStorageRepository` also exposes a
protected `getByFilter(predicate)` (initialize, read all, filter), so lookups by
a non-key field live in the repository instead of being re-implemented by every
caller.

- **SignersStorageRepository** (`SIGNERS` table) — persists `ISignerStorageRecord`
  (`{ id, type, encryptedData, encryptedDataKey, fingerprint, createdAt }`) and
  offers `findSignerByFingerprint(fingerprint)`.
- **AccountsStorageRepository** (`ACCOUNTS` table) — persists
  `IAccountStorageRecord` (`{ id, signerId, name, index, fingerprint, createdAt }`)
  and offers `getAccountsBySignerId(signerId)` and
  `findAccountByFingerprint(fingerprint)`.
- **TransactionReservationsStorageRepository** (`TRANSACTION_RESERVATIONS` table) —
  persists `ITransactionReservationsStorageRecord`
  (`{ id, networkId, signerId, encryptedData, createdAt }`), where `encryptedData`
  is the JSON of `ISerializedTransactionReservationPrivateData` encrypted with the
  signer's data key. Reads are scoped through
  `getTransactionReservationsBySignerId(signerId)`, and
  `deleteTransactionReservationsBySignerId(signerId)` removes them together with
  the signer when a wallet is deleted.
- **CustomNetworksStorageRepository** (`CUSTOM_NETWORKS` table) — persists
  `ICustomNetworkStorageRecord` (`{ id, name, config, createdAt, updatedAt }`) so
  runtime-registered custom networks survive a reload. `config` is a full
  `INetworkConfig`, `nodeApiProfile` included; rows written before that field
  existed are skipped with a warning on restore (no schema migration).
  `nativeTokenDecimals` is stored when the network sets it; a row without it is
  restored with 8 decimals, and a row with an invalid value is skipped with a
  warning.
- **InsensitiveCacheStorageRepository** (`INSENSITIVE_CACHE` table) — persists
  `IInsensitiveCacheRecord` (`{ id, address }`) for the optional address cache.
- **StorageMetadataStorageRepository** (`STORAGE_METADATA` table) — holds the
  schema bookkeeping described below.

These repositories are orchestrated by `StorageManager` (and
`InsensitiveCacheStorageManager`) in the service layer — see `SERVICES.md`.

### StorageMetadataStorageRepository (`src/domains/StorageMetadataStorageRepository/index.ts`)

A single row (`id: "schema"`) recording the persisted data version and whether
a migration or a storage restore is in flight.

```ts
interface IStorageMetadataRecord extends ITableRecord {
    version: number;
    pendingVersion?: number | null;
    rollbackFailure?: string | null;
    importInProgress?: boolean | null;
    createdAt: number;
    updatedAt?: number;
}
```

```ts
getVersion(): Promise<number | null>
saveVersion(version: number): Promise<void>          // also clears pendingVersion

getPendingVersion(): Promise<number | null>
markPendingMigration(version: number): Promise<void>
clearPendingMigration(): Promise<void>

getRollbackFailure(): Promise<string | null>
markRollbackFailure(reason: string): Promise<void>

getRawDB(): ITableService<ITableRecord>              // inherited, used by the runner
```

The three fields answer three different questions, and the combination is what a
restart reads to decide whether it may proceed:

- `version` — the schema the data is known to be on.
- `pendingVersion` — a migration was started and has not reported an outcome.
  Non-null at startup means the previous run was interrupted.
- `rollbackFailure` — a migration failed **and** its rollback failed. This is the
  sticky flag that makes storage permanently unsafe to auto-migrate.

`saveVersion` clears `pendingVersion` in the same write, so a completed migration
cannot leave a stale in-flight marker behind. A missing row is treated as
`BASELINE_STORAGE_VERSION` (fresh storage), and the row is created lazily on the
first write. This table is deliberately excluded from migration backups and from
the rollback's table cleanup — the bookkeeping has to survive the operation it
describes.
