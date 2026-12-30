# Utils & Config Reference

This file documents the helper utilities in `src/utils`, the shared fabrics, and
the runtime constants in `src/config`.

---

## Config (`src/config/index.ts`)

Runtime defaults used across the SDK.

- `NATIVE_TOKEN_DECIMALS_AMOUNT: number` — native token decimals of a network
  whose config does not set `nativeTokenDecimals` (8). The default is applied
  once, when the network record is built (`createNetworkConfigSnapshot`), and
  for a stored reservation saved before reservations carried their precision.
- `MAX_NATIVE_TOKEN_DECIMALS: number` — the largest accepted
  `nativeTokenDecimals` (18). The accepted range is `0 … 18`.
- `DEFAULT_ASSET: Asset` — the default `ASI` asset instance (8 decimals); the
  native asset of a network is built by `getNativeAsset(config)` (see
  `DOMAINS.md`).
- `DEFAULT_PHLO_LIMIT: number` — default phlo limit for deploys (500000).
- `DEFAULT_PHLO_PRICE: number` — fallback phlo price (1), used only while the
  node minimum of the current network is unknown (before it is read, or when the
  read fails). Deploys are signed with the node minimum by default, see
  `NetworkSession` in `DOMAINS.md`.
- `DEFAULT_NODE_STORAGE_DIR: string` — default `node-persist` directory (`./storage`).
- `PERSISTED_STORAGE_DUMP_TYPE: string` and `PERSISTED_STORAGE_DUMP_VERSION: number`
  identify encrypted storage dumps (`asi-wallet-storage-dump`, version `1`). The
  dump format version is separate from the storage schema version. See
  [Persisted storage backups](SERVICES.md#persisted-storage-backups).
- `GasFee: { MIN: 170000n; MAX: 250000n }` — gas fee bounds (`bigint`). `MAX` is
  the transfer gas reserve on the `scala` profile; on `rust` a transfer reserves
  its signed budget, `phloLimit * phloPrice` (see `NodeApiAdapter` in
  `DOMAINS.md`).
- `DEPLOY_STATUS_POLLING_TIMEOUT: number` — deploy watch timeout (3 min). A
  `TransactionReservationsManager` watch on the `rust` profile uses the
  reservation's remaining lifetime instead, so a queued deploy keeps being
  watched (see `SERVICES.md`).
- `RESERVATION_EXPIRATION_TIME: number` — reservation TTL on the `scala` profile
  (5 min).
- `DEPLOY_PENDING_EXPIRATION_TIME: number` — reservation TTL on the `rust`
  profile (45 min), because an accepted deploy can wait in the node's deploy
  queue for longer than the fixed watch timeout and reservation TTL (see
  `SERVICES.md`).
- `DEPLOY_VERDICT_REQUEST_TIMEOUT: number` — the longest a validator verdict
  request may take (2s); a client configured with a shorter timeout keeps its
  own (see `ValidatorClient` in `DOMAINS.md`).

Signing-session policy:

- `RequirePassword` — string enum-like const: `"once-per-session"` (default) |
  `"every-signature"`. Controls whether the client holds an unlocked session.
- `DEFAULT_AUTO_LOCK_MS: number` — default session auto-lock delay (15 min). It
  applies both to `Client` and to a `SigningSession` held without an explicit
  `autoLockMs`; a non-positive value disables the session instead.

Teardown:

- `DEFAULT_DRAIN_TIMEOUT_MS: number` — how long `LifecycleGuard.drain` waits for
  in-flight operations before giving up (10s). It bounds `Client.close` and
  `Client.clearPersistence` so a hung request cannot block a logout forever.
- `SUBMISSION_SETTLE_TIMEOUT_MS: number` — how long reopening a wallet waits for
  its in-flight deploy submissions: `DEFAULT_REQUEST_TIMEOUT` (30s) plus
  `DEFAULT_DRAIN_TIMEOUT_MS`, 40s in total. A submission still running after it
  makes the open fail with `WalletActionInProgressError` (`SUBMIT_DEPLOY`).

Storage schema:

- `CURRENT_STORAGE_VERSION: number` — the schema version this build writes (`1`).
- `BASELINE_STORAGE_VERSION: number` — the version assumed for storage that
  carries no schema record yet (`1`). Migrations may only declare versions in
  `BASELINE + 1 .. CURRENT`.

Data export:

- `ExportFormat` — `"json"` | `"csv"` (const object + matching type).
- `KeyfileTypes` — enum of envelope `type` tags: `WALLET` (`"asi-wallet-keyfile"`)
  and `ACCOUNT` (`"asi-account-keyfile"`). Replaces the single
  `ASI_WALLET_KEYFILE` constant, because the two keyfile kinds must not be
  interchangeable.
- `ASI_WALLET_KEYFILE_VERSION: number` — keyfile envelope version (`1`); import
  refuses anything else.
- `MAX_KEYFILE_ACCOUNTS: number` — the most accounts a wallet keyfile may carry
  (`1000`).
- `MAX_KEYFILE_ACCOUNT_NAME_LENGTH: number` — the longest account name a wallet
  keyfile may carry (`128`).
- `TRANSACTIONS_CSV_HEADERS: string[]` — column order for CSV transaction export.

---

## Constants (`src/utils/constants/index.ts`)

- `PRIVATE_KEY_LENGTH: number` — secp256k1 private key length in bytes (32).
- `ASI_CHAIN_PREFIX: { coinId: string; version: string }` — address payload prefix.
- `ASI_COIN_TYPE: number` — BIP-44 coin type (60).
- `ASI_DECIMALS: number` — ASI decimals (8).
- `HEX_RADIX: number` — hex radix (16).
- `HEX_BYTE_PADDING: number` — hex padding width for buffer conversion (64).
- `POWER_BASE: number` — base for power calculations (10).
- `ASI_BASE_UNIT: bigint` — atomic multiplier `BigInt(POWER_BASE) ** BigInt(ASI_DECIMALS)`.
- `MAX_INT64: bigint` — `2^63 - 1`. A Rust transfer amount above it is written
  as a Rholang BigInt literal (`n` suffix).
- `MAX_UINT256: bigint` — `2^256 - 1`, the upper bound of a single amount, a
  balance, a phlo price and a maximum phlo charge on the `rust` profile.
- `MAX_CLASSIC_PHLO_PRICE: bigint` — `Number.MAX_SAFE_INTEGER` as a `bigint`,
  the phlo price bound of the `scala` profile and the default bound of
  `validateDeployPayload`.
- `SCALA_FAULT_TOLERANCE_THRESHOLD: number` — finalization threshold (0.99).
- `RUST_FAULT_TOLERANCE_THRESHOLD: number` — **deprecated** (0.33). The `rust`
  profile no longer reads `faultTolerance`; finalization comes from
  `finalizationState`. Kept for compatibility, removed in the next major
  (`TODO(next-major)`).
- `INVALID_BLOCK_NUMBER: number` — sentinel for a failed block-number read (-1).
- `DEFAULT_BIP_44_PATH_OPTIONS` — `{ coinType: ASI_COIN_TYPE, account: 0, change: 0, index: 0 }`.
- `HTTP_CLIENT_ERROR_MIN_STATUS` / `HTTP_CLIENT_ERROR_MAX_STATUS` — `400` and
  `499`, the status range `isRejectedByServer` treats as a final refusal.
- `HTTP_CONFLICT_STATUS` / `HTTP_SERVICE_UNAVAILABLE_STATUS` — `409` and `503`,
  the statuses of a duplicate deploy and of the node's admission, queue and
  `validator_not_bonded` refusals.
- `MILLISECONDS_IN_SECOND: number` — `1000`, converts a `Retry-After` in seconds.
- `MAX_TIMER_DELAY_MS: number` — `2_147_483_647` (`2^31 - 1`), the longest delay
  a single `setTimeout` can hold; `setLongTimeout` re-arms past it.
- `ACCOUNT_KEY_PREFIX: string` — `"ACCOUNT"`, namespaces account fingerprints in
  the wallet operation guard. It lives here rather than in `Wallet` so that the
  guards can import it without importing `Wallet`.

Numeric-format patterns, shared so the same rule is not re-typed per call site:

- `DIGITS_ONLY_REGEX` — `/^\d+$/`, the atomic-amount parser's accepted form.
- `CANONICAL_INTEGER_REGEX` — `/^(0|[1-9]\d*)$/`, an integer with no leading
  zeros. Used by `Bip44Path.parse`, where `044'` and `44'` must not be the same
  path.
- `INTEGER_REGEX` / `DECIMAL_REGEX` — signed integer and decimal forms.
- `NON_NEGATIVE_INTEGER_REGEX` / `NON_NEGATIVE_DECIMAL_REGEX` — the unsigned
  forms, behind the `isSerializedInteger` and `isSerializedDecimal` guards that
  validate amounts coming back out of the vault.

---

## Codec (`src/utils/codec/index.ts`)

Base16/base58/base64 and bigint conversions.

```ts
encodeBase58(hex: string): string       // hex -> bytes -> bs58
decodeBase58(value: string): Uint8Array
decodeBase16(hex: string): Uint8Array   // hex string (no 0x) -> bytes
encodeBase16(bytes: Uint8Array): string // bytes -> lowercase hex
arrayBufferToBase64(buffer: ArrayBuffer): string
base64ToArrayBuffer(base64: string): ArrayBuffer
bufferToBigInt(buffer: Uint8Array): bigint
bigIntToBuffer(num: bigint): Uint8Array // padded to HEX_BYTE_PADDING

toUint8Array(value: unknown): Uint8Array
```

`toUint8Array` moved here from `@utils/functions`. It is a decoder, which is what
this module is for, and the move also broke the cycle between the codec and the
guards: the guards need `toUint8Array` to check a stored private key, and
`toUint8Array` needs the byte guards, so the two could not both live in
`functions`.

It accepts the four shapes a byte array can take once it has been through JSON:
a `Uint8Array`, a Node `Buffer` envelope (`{ type: "Buffer", data: [...] }`), a
plain array, and an index-keyed object. **Every element is now checked**: each
entry must be an integer in `0 … 255`, and for an index-keyed object the keys
must be `"0"`, `"1"`, … in order, with no gaps and nothing extra. Without those
checks, `Uint8Array.from` coerced whatever it found — `null` and a fractional
value became `0`, `Object.values` on `{ 1: 2, 0: 1 }` produced bytes in an
arbitrary order — and a tampered record silently decoded into a different, valid
looking key. An unsupported shape or a bad byte throws.

## Functions (`src/utils/functions/index.ts`)

### Ids

```ts
genRandomHex(size: number): string
generateRandomId(): string  // `res_${Date.now()}_${genRandomHex(8)}`
```

### Amount conversion

The amount helpers are **decimals-parametric** — the token decimals are passed
explicitly. `Client.toExactAtomicAmount` / `toAtomicAmount` / `toDisplayAmount`
pass the `nativeTokenDecimals` of the current network for you.

```ts
toExactAtomicAmount(amount: string, decimals: number): bigint
toAtomicAmount(amount: number | string, decimals: number): bigint // @deprecated
fromAtomicAmountToNumber(atomicAmount: bigint, decimals: number): number
fromAtomicAmount(atomicAmount: bigint, decimals: number): string // = fromAtomicAmountToString
parseAtomicAmount(value: unknown): bigint | null
```

`toExactAtomicAmount` is the exact converter for user input and any decimal
string. It takes a **string only**, so an amount never passes through a
floating-point `Number`, and it converts without rounding or truncating:

- the accepted form is an optional `-`, digits, and an optional fraction
  (`/^(-?)(\d+)(?:\.(\d+))?$/`) after trimming surrounding whitespace;
  thousands separators, inner spaces, a leading `+`, `.5`, `5.` and exponent
  notation throw `Error('Invalid amount format')`;
- fractional digits beyond `decimals` are accepted only when they are zeros
  (`"1.50000000000"` is fine at 8 decimals); a nonzero digit there throws
  `RangeError('Amount has more than N decimal places')`;
- `decimals` must be a non-negative safe integer, otherwise it throws
  `RangeError`.

The result is not bounded: callers that need a uint256 amount check it with
`isUint256`.

`toAtomicAmount` is **deprecated** in favour of `toExactAtomicAmount` and kept
for compatibility (`TODO(next-major, Issue #218)`: make it as strict or remove
it). It now scales the integer part by the `decimals` it is given; it used to
scale by `10^8` whatever `decimals` was, which gave a wrong result for any other
precision. For 8 decimals the result is unchanged.

`parseAtomicAmount` is the strict inbound parser for an atomic amount of unknown
provenance. It accepts a non-negative safe integer `number` or a string of digits
only, and returns `null` for everything else — floats, negatives, values beyond
`Number.MAX_SAFE_INTEGER`, and non-numeric input. A digit string is not bounded,
so a wide amount sent as a string keeps its exact value. Node balances use a
stricter check in `AssetsService` for canonical integer syntax and the uint256
range. Exploratory deploy parsing preserves malformed integer tokens such as
`1.0` in balance expressions so the service can reject them.

`toAtomicAmount` handles negatives and thousands separators, validates format,
truncates excess fractional digits, and pads to the allowed decimals. It throws
`Error('Invalid number')` for non-finite numbers, `Error('Cannot process empty
amount')` for empty input, and `Error('Invalid amount format')` for malformed
input. `fromAtomicAmount` trims trailing zeros and a bare trailing `.0`.
`fromAtomicAmountToNumber` warns and returns a possibly-imprecise `Number` when the
integer part exceeds `Number.MAX_SAFE_INTEGER`.

### Byte helpers

`toUint8Array` now lives in [Codec](#codec-srcutilscodecindexts).

Secret decryption is not a util: `decryptSignerData` lives on `CryptoService`
(see `SERVICES.md`).

### URL & address helpers

```ts
buildUrl(pathPrefix: string, params?: IUrlParams): string // fills :path params, appends path segments, adds the query string
normalizeAddress(address: string | undefined): string     // trim + lowercase
isSameAddress(address: string | undefined, other: string | undefined): boolean
resolveTransferType(from: string, viewerAddress: string): TransactionType // "send" | "receive"
```

```ts
interface IUrlParams {
    path?: Record<string, IUrlValue>;          // replaces :name placeholders
    pathSegments?: IUrlValue[];                // appended as /segment, in order
    query?: Record<string, IUrlValue | undefined | null>;
}
```

`pathSegments` appends each value to the end of the path as its own URL-encoded
segment. An `undefined` or empty value means "no segment" and is skipped, so an
optional segment can be passed as is; trailing slashes of the path are dropped
before a segment is appended, so no double slash appears. Without the field
`buildUrl` behaves exactly as before. `ObserverClient.getBlocks` uses it for the
optional `depth` (`/api/blocks/{depth}`).

`isSameAddress` compares two addresses after normalization and is **false for two
blanks**: an empty or missing address is not equal to another missing one, which
matters because a reservation's optional `to` is absent for a deploy and must not
be read as matching every account without an address.

`resolveTransferType` is the single definition of transfer direction: a transfer
is `send` when its `from` is the address of whoever is reading it, and `receive`
otherwise. Both the indexer mapper and the reservation fabric call it, which is
what lets one stored reservation be rendered correctly for the sender and for the
recipient.

### Network config comparison

```ts
isNetworkConfigChanged(current: INetworkConfig, update?: Partial<INetworkConfig>): boolean
isNetworkConnectionChanged(current: INetworkConfig, update?: Partial<INetworkConfig>): boolean
isSameNetworkConfig(first: INetworkConfig, second: INetworkConfig): boolean
```

`isNetworkConfigChanged` reports whether an update changes any field of
`NETWORK_CONFIG_FIELDS` (the endpoint URLs, `nodeApiProfile` and
`nativeTokenDecimals`, and the optional service URLs).
`isNetworkConnectionChanged` looks only at `NETWORK_CONNECTION_FIELDS` (the
node and indexer URLs and `nodeApiProfile`). A field the update leaves
`undefined` counts as unchanged. `Client.updateNetwork` drops the
reservations of open wallets only on a connection change: every reservation
carries its own precision, so a change of `nativeTokenDecimals` alone keeps
them. `isSameNetworkConfig` (behind `validateNetworkUniqueness`) still compares
the precision, so two networks that differ only in decimals are distinct. It
does not compare the optional service URLs, so those URLs alone do not make a
network distinct.

The optional `shardId` also participates in config change detection.
Setting it to `undefined` explicitly clears the signing shard. Omitting it
keeps the current value. The shard setting has no effect on network
uniqueness or reservation cleanup.

### Error messages

```ts
getErrorMessage(error: unknown, fallback: string): string
```

Extracts a readable message from anything a `catch` can produce, in order: a
non-blank string, an `Error` (its `message`, or its `name` when the message is
empty), any object with a non-blank string `message`, and finally the `fallback`.
The fallback is normally an `UnknownErrorReason` member naming the subsystem that
failed silently, so a caught `undefined` from browser storage still produces a
sentence. It is the reason no SDK error can now surface with an empty message or
as `[object Object]`.

```ts
getErrorResponse(error: unknown): AxiosResponse | undefined
getResponseDataField(response: AxiosResponse | undefined, field: string): unknown
parseRetryAfterMs(value: unknown, now?: number): number | undefined
```

`getErrorResponse` returns the response of an axios error and `undefined` for
anything else; `getResponseDataField` reads one field of a JSON object body.
`DeployService` reads the node's `error`, `message` and `cause` through them.
`parseRetryAfterMs` turns a `Retry-After` header into milliseconds: a number of
seconds, or an HTTP date counted from `now` (never negative). Anything else is
`undefined`.

### Decrypted payload parsing

```ts
parseDecryptedJson<T>(
    payload: string,
    source: CorruptedDataSource,
    isExpectedStructure: (value: unknown) => value is T,
): T
```

The one way plaintext coming out of the vault becomes a typed value. It parses
and then validates, raising `CorruptedDataError` with the given `source` for
either failure. Decryption succeeding only proves the password was right; it says
nothing about the record being the shape the caller expects, which is why both
the signer secret and the reservation payload go through this instead of a bare
`JSON.parse`.

### Selection

```ts
selectByField<T, K extends keyof T>(
    items: T[],
    field: K,
    values: readonly T[K][],
): { selected: T[]; missingValues: T[K][] }
```

Picks the items whose `field` is in `values` and, crucially, reports which
requested values matched nothing. Keyfile import uses it to narrow accounts to
the requested derivation indexes and to reject a selection that names an index
the keyfile does not contain, instead of silently importing a subset.

### Schema stamping

```ts
withSchemaVersion<T extends ITableRecord>(record: T): T
```

Returns the record with a `schemaVersion` defaulted to
`BASELINE_STORAGE_VERSION` when absent. A helper for per-record migrations: it is
not wired into any write path yet, since the current schema version is the
baseline.

### Failure isolation

```ts
runProtected(run: () => void | Promise<void>, onFailure: (error: unknown) => void): void
```

Runs a callback that must never take its caller down with it. A synchronous throw
is caught; a returned thenable (detected through the `isPromiseLike` guard) gets
a `.catch`, so a rejected promise reaches `onFailure` too. It returns `void`
without awaiting anything, which is the point: the caller keeps going regardless.
`ClientEventBus` uses it for every listener invocation and for the error handler
itself, `DeployStatusPoller` for every watch callback, and
`TransactionReservationsManager` and `ReservationAdapter` for every reservation
callback and subscriber.

### Long timers

```ts
type TCancelTimer = () => void;
setLongTimeout(callback: () => void, delayMs: number): TCancelTimer
```

A `setTimeout` that also works for delays longer than `MAX_TIMER_DELAY_MS`
(`2^31 - 1` ms, about 24.8 days), which a plain `setTimeout` fires almost
immediately. The deadline is fixed at `Date.now() + delayMs`, and the timer
re-arms in steps of at most `MAX_TIMER_DELAY_MS` until it is reached; `Infinity`
never fires. The returned function cancels the timer. `DeployStatusPoller` uses
it for the watch timeout and `TransactionReservationsManager` for reservation
expiry.

---

## Validators (`src/utils/validators/index.ts`)

Account-name, address, private-key, URL, node-profile, and reservation-payload
validation. The module is split into two files behind one barrel:

- `primitives.ts` — checks that depend on nothing but a value and a range
  (`isIntegerInRange`, the private-key checks). It imports no domain module.
- `domain.ts` — checks that need SDK types (addresses, node profiles, reservation
  payloads).

The split exists to break import cycles. `Bip44Path` needs `isIntegerInRange`
and the guards need `isPrivateKeyValid`, and both used to pull in the whole
validators barrel, which pulled the domain layer back in. Internal callers import
`@utils/validators/primitives` directly; the barrel stays the public surface.

```ts
isIntegerInRange(value: number, min: number, max: number): boolean
validateAccountName(name: string, maxLength?: number): { isValid: boolean; error?: string }
validateWalletAccountCount(count: number): { isValid: boolean; error?: string }
validateAddress(address: string): AddressValidationResult
isAddress(address: string): address is Address // type-guard over validateAddress
validatePrivateKey(privateKey: Uint8Array): { isValid: boolean; error?: string }
isPrivateKeyValid(privateKey: Uint8Array): boolean              // boolean shorthand
validateUrl(url: string): { isValid: boolean; error?: string } // non-empty http/https URL with a host
isValidUrl(url: string): boolean                               // boolean shorthand
validateNodeApiProfile(profile: unknown): { isValid: boolean; error?: string } // membership in NodeApiProfile
validateNativeTokenDecimals(decimals: unknown): { isValid: boolean; error?: string } // undefined or an integer 0…MAX_NATIVE_TOKEN_DECIMALS
validateBlockNumber(blockNumber: unknown): { isValid: boolean; error?: string }       // non-negative safe integer, number or canonical digit string
validateNetworkConfigUrls(config: Partial<INetworkConfig>, options: { allowEmpty: boolean; rejectUndefinedRequiredUrls?: boolean }): { isValid: boolean; error?: string }
validateNetworkUniqueness(name: NetworkName, config: INetworkConfig, otherRecords: INetworkRecordInput[]): { isValid: boolean; error?: string }
```

`validateNativeTokenDecimals` treats `undefined` as "not set" and accepts it; any
explicit value must be an integer from `0` to `MAX_NATIVE_TOKEN_DECIMALS`
("Native token decimals must be an integer from 0 to 18"). It runs, through
`ensureValid`, on every network write boundary (the network fabric and
`NetworkConfigProvider.initialize` / `set` / `add` / `update`) and on a
reservation payload. `restoreCustomNetworks` uses its `isValid` to skip a stored
network with a broken value instead of failing the whole restore.

`validateBlockNumber` checks the latest block number read from a Rust node
(`blockInfo.blockNumber`), which may come as a number or as a string. Leading
zeros (`"0123"`) are rejected. `RustNodeApiAdapter.getLatestBlockNumber` throws
on a failed check, and `BlockService` turns that into `INVALID_BLOCK_NUMBER`.

`validateNetworkConfigUrls` runs `validateUrl` over every endpoint field present
in the config (`NETWORK_URL_FIELDS` and `NETWORK_SERVICE_URL_FIELDS`); `allowEmpty`
lets the built-in seed config keep empty node and indexer URL placeholders.
Optional service URLs must be non-empty when supplied.
`validateNetworkUniqueness` rejects a network whose endpoints, profile and
precision equal another network's ("Network with the same config already
exists") or whose name is taken ("Network with the same name already exists");
callers pass the other networks, excluding the one being updated. Both are used
by the network fabric and by `NetworkConfigProvider.set`.

`validatePrivateKey` checks both things a raw key can get wrong: the byte length
(`PRIVATE_KEY_LENGTH`, 32) and membership in the secp256k1 scalar range, via
`@noble/secp256k1`'s `isValidPrivateKey` — zero and any value at or above the
curve order are rejected. `Client.createPrivateKeyWallet` runs `isPrivateKeyValid`
before touching storage, so an imported key that could never sign is refused up
front instead of failing later at signing time.

Keyfile validation:

```ts
validateWalletKeyfile(source: unknown): { isValid: boolean; error?: string }
validateWalletKeyfileAccounts(source: unknown, walletType: WalletTypes): { isValid: boolean; error?: string }
```

`validateWalletKeyfile` checks the envelope: an object with the wallet keyfile
`type`, the supported `version`, a known `walletType`, and both encrypted
sections. `validateWalletKeyfileAccounts` checks the decrypted account list, in
order: a non-empty array of `{ name, index }` records; at most
`MAX_KEYFILE_ACCOUNTS`; a single account for a private-key keyfile; for each
account a non-blank name of at most `MAX_KEYFILE_ACCOUNT_NAME_LENGTH` characters
and an index that fits the wallet type (an integer in
`0 … Bip44Path.MAX_COMPONENT_VALUE` for HD, `null` for private key); and no
duplicate indexes. The first failing rule is reported.
[ImportKeyfileService](SERVICES.md#importkeyfileservice-srcservicesimportkeyfileserviceindexts)
turns a failure into `InvalidKeyfileError`.

They were private to `ImportKeyfileService` for one release, to break an import
cycle through the domain layer, and are back here now that they import only
types and leaf modules. The shape guards they call (`isEncryptedData`,
`isKeyfileWalletAccount`) stay in `@utils/guards`.

Amount, reservation, and deploy validation:

```ts
ensureValid(result: { isValid: boolean; error?: string }, context: IErrorContext): void
validatePositiveAmount(amount: bigint): { isValid: boolean; error?: string }
validateReservationPayload(payload: TCreateTransactionReservationPayload): { isValid: boolean; error?: string }
validateReservationUpdateTarget(currentReservation: ITransactionReservationInput, payload: TCreateTransactionReservationPayload): { isValid: boolean; error?: string }
validatePhloSettings(phlo: Pick<TDeployDetails, "phloLimit" | "phloPrice">, bounds: IPhloPriceBounds): { isValid: boolean; error?: string }
validateDeployPayload(payload: TDeployDetails, bounds?: IPhloPriceBounds): { isValid: boolean; error?: string } // default: { maxPhloPrice: MAX_CLASSIC_PHLO_PRICE }

interface IPhloPriceBounds {
    maxPhloPrice: bigint;
    minPhloPrice?: bigint;         // defaults to 1
    maxPhloLimit?: bigint | null;  // defaults to null, no upper bound for the limit
}
```

`validateReservationUpdateTarget` is the update-only rule: the new payload must
name the same account and the same network as the reservation it replaces. The
precision may differ: an update rebuilds the reservation with the precision of
its network.

`ensureValid` turns any `{ isValid, error }` result into a throw prefixed with
the caller's `context`, so a validator can be written once and used both as a
predicate and as an assertion without every call site repeating the same three
lines.

`validateReservationPayload` is the boundary check for an externally managed
reservation, run before anything is persisted. In order: a valid
`nativeTokenDecimals` when the payload sets one (`ReservationAdapter` fills a
missing one from the reservation network before the check); a non-empty `deployId`;
a `pendingAmount` above zero; a `gasCost` that is neither negative nor larger
than the amount being reserved. For a `transfer` it then requires a valid
recipient address (full `validateAddress`, so checksum and canonical form
included), a positive `amount`, and — the invariant that makes the reservation
mean anything — `amount + gasCost <= pendingAmount`. A reservation that does not
cover its own transfer plus gas would under-lock the balance and let the account
overspend, so it is refused rather than clamped. `gasCost` defaults to
`GasFee.MAX` for that comparison when the caller omits it.

`validateDeployPayload` is the boundary check every signed deploy passes through,
called from `TransactionService.signDeploy` and therefore covering `deploy` and
`transfer` as well. It rejects a blank `term`, phlo settings that fail
`validatePhloSettings`, and a `shardId` that is present but blank. Putting it at
the signing boundary means a caller cannot reach the signer with a payload the
node would reject, whichever entry point it used.

`validatePhloSettings` checks the phlo pair on its own; `ReservationAdapter` runs
it before it computes a reservation, and `validateDeployPayload` delegates to it.
Both values are optional (an omitted limit falls back to the configured default,
an omitted price to the node minimum). `phloLimit` must be an integer between `1` and
`Number.MAX_SAFE_INTEGER`, and not greater than `maxPhloLimit` when it is given;
that error is "Phlo limit N must not be greater than the node maximum M". The
comparison is done in `bigint`, so a maximum above `Number.MAX_SAFE_INTEGER` is
accepted and never refuses a safe limit. `phloPrice` (`PhloPrice`: `number | string | bigint`)
must be a canonical non-negative integer (`isUint256`) between `1` and
`maxPhloPrice`; the error is "Phlo price must be a positive integer not greater
than N". It must also not be below `minPhloPrice`; that error is "Phlo price must
not be less than the node minimum N". The validator does not know about node
profiles or nodes: the bounds come from the caller, which reads the upper one from
the node API adapter of the current network
(`NodeApiAdapter.getMaxPhloPrice()`: `MAX_CLASSIC_PHLO_PRICE` on `scala`,
`MAX_UINT256` on `rust`) and the lower one from its `NetworkSession`
(`getMinPhloPrice()`), with the limit maximum from the same session
(`getMaxPhloLimit()`). Without `minPhloPrice` the lower bound is `1`, and without
`maxPhloLimit` (or with `null`) the limit has no node maximum, as before.
On `scala` a string price within the bound is now
accepted as well and signed as a number.

`validateUrl` powers custom-network endpoint validation in
`NetworkConfigProvider`; `validateNodeApiProfile` guards the `nodeApiProfile`
field on the same write paths and is the source of truth behind the
`isNodeApiProfile` guard.

`validateAccountName` requires a non-blank name and defaults to 128 characters.
Callers can request a shorter limit. `validateWalletAccountCount` checks the
1000-account limit used by wallet mutations and keyfile validation.

`validateAddress` runs a full decode + checksum check and returns a deterministic
`errorCode` (`AddressValidationErrorCode`):

- `INVALID_PREFIX` — must start with `1111`
- `INVALID_LENGTH` — 50–54 chars
- `INVALID_ALPHABET`
- `INVALID_BASE58`
- `INVALID_HEX_LENGTH`
- `INVALID_CHAIN_PREFIX`
- `INVALID_CHECKSUM`
- `NON_CANONICAL` — re-encoding differs from the input

---

## Guards (`src/utils/guards/index.ts`)

Type guards for untrusted values: parsed JSON, decrypted payloads, caught errors,
and discriminated unions. Split the same way as the validators, behind one
barrel:

- `primitives.ts` — structural checks over `unknown` with no SDK types involved.
- `domain.ts` — checks that narrow to an SDK type.

Primitives:

```ts
isRecord(value: unknown): value is Record<string, unknown>
isValidByte(value: unknown): value is number            // integer 0…255
isByteIndexedRecord(value: object): value is Record<string, number> // keys "0","1",… in order
isValueInConst<T extends readonly string[]>(value: unknown, values: T): value is T[number]
isSerializedInteger(value: unknown): value is string    // digits only
isSerializedDecimal(value: unknown): value is string    // digits with an optional fraction
isRecordWithMessage(value: unknown): value is { message: string }
isErrorWithMessage(value: unknown): value is Error
isPromiseLike(value: unknown): value is PromiseLike<unknown>
isRejectedByServer(value: unknown): boolean             // axios error with a 4xx response
```

Domain:

```ts
isCustomCreateHDWalletOptions(options: TCreateHDPathWalletOptions): options is { customHDPath: Bip44Path }
isPrivateKeySecretData(secretData: IPrivateKeyCredentials | IHDSecret): secretData is IPrivateKeyCredentials
isNodeApiProfile(value: unknown): value is NodeApiProfile
isDeployAdmissionCode(value: unknown): value is DeployAdmissionCode
isDeployRejectionCode(value: unknown): value is DeployRejectionCode
isDeployQueueRefusalCode(value: unknown): value is DeployQueueRefusalCode
isDeployQueueCause(value: unknown): value is DeployQueueCause
isDeployVerdictStatus(value: unknown): value is DeployVerdictStatus  // REJECTED, EXPIRED, FAILED
isDeployTerminalStatus(status: DeployStatus): boolean               // FINALIZED or a verdict
isNativeTokenDecimals(value: unknown): value is number               // integer 0…MAX_NATIVE_TOKEN_DECIMALS
isBlockNumber(value: unknown): value is number | string              // non-negative safe integer, number or canonical digit string
isUint256(value: unknown): value is number | string | bigint         // canonical integer 0…MAX_UINT256
isPhloPrice(value: unknown): value is number | string | bigint       // isUint256 and greater than 0
isStoredSecret(value: unknown): value is TStoredSecret
isSerializedReservationPrivateData(value: unknown): value is ISerializedTransactionReservationPrivateData
isRestorableReservationData(value: unknown, networkId: NetworkId, knownNetworkIds: Set<NetworkId>): value is ISerializedTransactionReservationPrivateData

isEncryptedData(value: unknown): value is EncryptedData
isKeyfileAccount(value: unknown): value is IKeyfileAccount
isKeyfileWalletAccount(value: unknown): value is IKeyfileWalletAccount
```

`isUint256` is the single uint256 check of the SDK. A `number` must be a safe
non-negative integer, a `string` must match `CANONICAL_INTEGER_REGEX` (no sign,
no leading zeros, no fraction or exponent) and a `bigint` must be non-negative;
the value must not exceed `MAX_UINT256`. It bounds a Rust transfer amount, a
balance read from the node, a phlo price, the maximum phlo charge, and the price
written by the uint256 deploy serializer. `isPhloPrice` adds "greater than 0" on
top of it and is how `NetworkSession` accepts the `minPhloPrice` a node reports
(a decimal string on `rust`, a number on `scala`).

`isNativeTokenDecimals` and `isBlockNumber` are the guards behind
`validateNativeTokenDecimals` and `validateBlockNumber`.

`isValueInConst` is what lets a union derived from an `as const` tuple be checked
at runtime against that same tuple — `TRANSACTION_RESERVATION_KINDS`,
`NODE_API_PROFILES` and the deploy refusal and verdict tuples of the `Deploy`
domain (`isDeployAdmissionCode` and the guards after it) are used this way, so
the type and the check can never drift apart. The deploy guards narrow the
untyped `error` and `cause` fields of a node response and the validator's
`state`.

`isStoredSecret` and `isSerializedReservationPrivateData` guard the **decrypt
boundary**. A record that decrypts is not thereby trustworthy: it may have been
written by a different build, or tampered with before encryption, or simply be
the wrong record. `isStoredSecret` requires either a private key that survives
`toUint8Array` and lies inside the secp256k1 range, or a valid BIP-39 mnemonic
with a parseable BIP-44 root path. `isSerializedReservationPrivateData` checks
the account id, the serialized amount, a finite expiration, a known `kind`, and
the details block, where the amounts must match the serialized-decimal form and
the timestamp must parse; a `nativeTokenDecimals`, when present, must pass
`isNativeTokenDecimals` (a reservation stored before the field existed has none
and is restored with 8 decimals). Both are called through `parseDecryptedJson`, so a
failure becomes `CorruptedDataError` rather than a malformed object entering the
domain.

The three keyfile guards narrow untrusted parsed JSON at the import boundary,
where nothing about the shape can be assumed. `isEncryptedData` checks the four
fields a ciphertext envelope must carry (`data`, `salt`, `iv`, `version`);
`isKeyfileWalletAccount` accepts `{ name, index }` and `isKeyfileAccount` the
richer `{ name, address, index }` of a standalone account keyfile. Both treat a
`null` index as valid, since private-key accounts have no derivation index.

`isRecordWithMessage` and `isErrorWithMessage` back `getErrorMessage`: the first
accepts any object carrying a non-blank string `message` (a rejected plain object
from a foreign library), the second additionally requires a real `Error`, which
is what `DeployStatusPoller` uses to decide whether a caught value can be
rethrown as-is or has to be wrapped.

`isPromiseLike` is a structural check (`then` is callable) rather than an
`instanceof Promise`, so `runProtected` also catches rejections from async
listeners returning a foreign thenable.

`isRejectedByServer` is `true` only for an axios error that carries a response
with a status between `HTTP_CLIENT_ERROR_MIN_STATUS` and
`HTTP_CLIENT_ERROR_MAX_STATUS`: the node read the deploy and refused it.
`DeployService.submitSignedDeploy` uses it as the last refusal rule: it first
checks a duplicate deploy (`409`) and the refusals it recognizes by status and
`error` code (including the ones sent with `503`), and only then maps any other
`4xx` to a plain `DeploySubmissionRejectedError`. A missing response (dropped
connection, timeout), an unrecognized `5xx`, or a non-axios error is `false`,
and the outcome stays unknown (`DeploySubmissionUnknownError`).

`isRestorableReservationData` is the restore-time filter for a stored
reservation: well-formed private data (`isSerializedReservationPrivateData`), not
expired yet, and on a network the client still knows. A record that fails it is
deleted instead of restored.

`isNodeApiProfile` narrows untyped values at the storage boundary
(`restoreCustomNetworks`), mirroring how `isValidUrl` sits on top of
`validateUrl`. It reads `NODE_API_PROFILES` through `isValueInConst` rather than
delegating to `validateNodeApiProfile`, which is what keeps the guards free of a
dependency on the validators.

`src/utils/index.ts` re-exports `./guards`, so these are part of the package's
public surface alongside the validators.

---

## Decorators (`src/utils/decorators/index.ts`)

Stage-3 method decorators used across storage, wallets, and the API layer.

Storage guards (on `ITableService` methods):

```ts
EnsureDatabaseInitialized; // awaits this.init() first
EnsureTableExists; // first arg must be an existing table name
SkipIfDatabaseNotInitialized;
SkipIfTableExists;
```

Wallet / client / API guards:

```ts
OnlyHDWallet; // throws HDWalletOnlyOperationError on non-HD wallets
EnsureAccountIsIdle; // throws AccountBusyError when the account has a running operation
EnsureApiClientManagerInitialized; // throws before ApiClientManager.initialize()
EnsureApiClientManagerConfigured; // throws when the network config isn't ready
EnsureWithInsensitiveCacheStorage; // throws when the cache-storage flag is off
```

`OnlyHDWallet` is synchronous and throws a typed
`HDWalletOnlyOperationError` naming the guarded method (read from the decorator
context), so a caller can branch on `code` and show which operation was refused.
It used to be `async` and to throw a plain `Error`, which forced every guarded
method to return a promise even when it was synchronous — `Wallet.removeAccount`
is one, and it can now stay synchronous under the guard.

`EnsureAccountIsIdle` replaces the former `EnsureActiveAccountExist`, which
existed only to assert that a wallet had an active account before signing.
Accounts are now addressed explicitly, so the interesting question is no longer
"is one selected" but "is this one in use": the decorator reads the `accountId`
from the **first argument** of the guarded method, asks the wallet's
`accountOperationsGuard` whether that key has any holders, and throws
`AccountBusyError` if it does. `Wallet.removeAccount` is its only use.

Lifecycle guards:

```ts
EnsureActive; // throws DomainClosedError once the domain has been closed
TrackOperation; // registers the returned promise with this.lifecycleGuard
SkipWhenInactive; // turns a void method into a no-op once isActive() is false
EnsureNotSuspended; // throws OperationsSuspendedError while an exclusive lifecycle action runs
```

`EnsureActive` works on anything satisfying `IClosableContext` (`isActive()`), so
it pairs with `ClosableDomain`; it names the offending class through
`this.constructor.name` in the error. `Client` puts it on every state-changing
method and leaves pure reads unguarded.

`TrackOperation` expects an `ITrackedOperationContext` (a `lifecycleGuard` field)
and wraps the call in `lifecycleGuard.track`, so the operation is counted among
the pending ones that `drain` waits for. `Client.transfer`, `Client.deploy`,
`Client.signDeploy`, and the reservation methods carry it, which is what makes a
logout wait for an in-flight deploy instead of tearing storage out from under it.

`SkipWhenInactive` is for teardown-tolerant writes: on a closed object the call
silently does nothing. `TransactionReservationsManager.add` and `close` use it, so
a submission that finishes after its wallet was closed cannot re-arm a watcher,
and a second `close` is harmless. `EnsureNotSuspended`
(`src/utils/decorators/lifecycleGuard`) sits on `LifecycleGuard.track` and reads
the guard's `LifecycleOperationGuardService`.

Network-registry guards (`src/utils/decorators/networkConfigProvider`):

```ts
EnsureNetworkConfigProviderReady; // throws before the registry is initialized
EnsureNetworkExist; // throws when the network id is unknown
EnsureNetworkNotDefault; // throws when mutating/removing a built-in network
EnsureNetworkRecordNotDefault; // same, for a whole record (INetworkRecordInput) passed as the first argument (set)
```

Network-busy guards (`src/utils/decorators/apiClientManager`):

```ts
EnsureCurrentNetworkNotBusy; // throws NetworkBusyError when the active network has work in flight
EnsureTargetNetworkNotBusy; // same check against the network id in the first argument
EnsureNetworkNotReconfiguring; // throws ReservationActionInProgressError (NETWORK_CLEANUP) while the target network is being updated or removed
```

The first two read `ApiClientManager`'s `NetworkBusyRegistry` and protect
`switchNetwork` / `updateNetwork` / `removeNetwork`.
`EnsureCurrentNetworkNotBusy` passes through untouched while the manager is not
ready yet, because there is no active network to protect at that point.
`EnsureNetworkNotReconfiguring` guards the opposite direction on
`runNetworkOperation`: it resolves the target network from the
`INetworkOperationOptions` argument (or the active network) and refuses to start
an operation while that network holds an exclusive reservation scope.

Network-write guards (`src/utils/decorators/networkManager`):

```ts
SerializeNetworkWrite; // runs the call through one module-level SerialOperationQueue
EnsureNetworkIsIdle;   // throws NetworkBusyError when the network id in the first argument is busy
```

`NetworkManager.updateNetwork` and `removeNetwork` apply `EnsureNetworkIsIdle`
**outside** `SerializeNetworkWrite`, so the busy check runs before the call joins
the queue and a busy network is refused at once.

Reservation-scope guards
(`src/utils/decorators/reservationAdapterManager`,
`src/utils/decorators/transactionReservationsManager`):

```ts
EnsureExclusiveNetwork;     // the first argument's network must be under an exclusive scope
EnsureExclusiveReservation; // the first argument's reservation must be under runExclusive
FailSubscriptionWhenInactive; // on a closed manager, calls the subscriber's onError(DomainClosedError) and returns a no-op unsubscribe
EnsureReservationsManagerActive; // (src/utils/decorators/reservationAdapter) throws DomainClosedError when the adapter's manager is closed
```

`FailSubscriptionWhenInactive` guards `TransactionReservationsManager.subscribe`,
and `EnsureReservationsManagerActive` guards the private submission step of
`ReservationAdapter`, which is what cancels a deploy whose wallet was closed
before it left.

These are structural assertions, not access control. Both guard a method that is
only safe inside a lock its caller is supposed to be holding:
`ReservationAdapterManager.removeNetworkReservations` must run inside
`runExclusiveNetworkAction`, and `TransactionReservationsManager.replace` inside
`runExclusive`. Each reads a predicate off its own context
(`isExclusiveNetwork`, `isExclusiveReservation`) and throws a message naming the
method and the scope it should have been called from. A future call site that
forgets the wrapper fails loudly at the first call instead of corrupting state
under a race that only shows up in production.

---

## Polyfills (`src/utils/polyfills/index.ts`)

```ts
setupBufferPolyfill(): void
```

Assigns Node's `Buffer` (from the `buffer` package) to `window.Buffer` when
missing. No-op outside the browser. Called by `MnemonicService` and
`KeyDerivationService` at module load.

---

## Fabrics

All fabrics live under `src/fabrics`, a top-level folder next to `src/utils`. Its
`index.ts` re-exports the signer, storage, and client fabrics; the transaction
reservation, network, and deploy phlo fabrics are imported by their own paths. The folder is internal —
`src/index.ts` does not re-export it, so fabrics are not part of the package
public surface; SDK code reaches them through the `@fabrics/*` alias.

### Signer fabric (`src/fabrics/signer.ts`)

Builds and restores the correct `Signer` subclass from encrypted material.

```ts
createSigner(payload: TCreateSignerPayload): Promise<Signer>  // HDSigner / PrivateKeySigner
createImportedSigner(payload: ICreateImportedSignerPayload): Promise<Signer>
restoreSigner(record: ISignerRecord): Signer
```

`createSigner` encrypts two things with the wallet password: the secret itself
and a freshly generated data key (`CryptoService.generateDataKeySecret`). Both
live on the signer as `encryptedSecret` / `encryptedDataKey`, and `restoreSigner`
rebuilds it from the stored record. The data key is what encrypts non-secret user
data such as transaction reservations; it is resolved through
`Signer.resolveDataKey(passwordProvider?)` — an active session already holds it,
otherwise the password decrypts it.

`createSigner` also computes the signer's **fingerprint** while it still has the
plaintext secret in hand, through the single `KeyFingerprintService.fromSecret`
entry point. It travels on `ISignerRecord` as a plaintext field and
`restoreSigner` passes it straight back, so it is available for duplicate
detection without decrypting anything. `Wallet.restore` is the one caller that
does not pass the stored value as is: it recomputes the fingerprint from the
decrypted secret, so that a legacy HD fingerprint is replaced in memory before
`WalletManager.open` writes it back (transitional, `TODO(next-major)`).

`createImportedSigner` builds a signer from an already-decrypted secret, which is
what wallet keyfile import has. It generates a fresh signer id, re-wraps the
secret in a `SecretsProvider` shaped for its type, and delegates to
`createSigner`.

```ts
interface ICreateImportedSignerPayload {
    secret: TDecryptedSecret;
    passwordProvider: SecretsProvider;
}
```

Delegating rather than assembling a signer directly is deliberate: an imported
wallet goes through the same encryption and the same **freshly generated data
key** as one created from scratch. The keyfile's ciphertext is never adopted as
the local at-rest ciphertext, so an imported wallet is encrypted under the
importing user's password with new salts and a new data key, independent of
whatever the exporting side used.

### Node API adapter fabric (`src/fabrics/nodeApiAdapter.ts`)

Builds the `NodeApiAdapter` subclass for a profile — see the adapter section of
`DOMAINS.md`.

```ts
createNodeApiAdapter(profile: NodeApiProfile, clients: IApiClients): NodeApiAdapter
```

### Deploy term fabric (`src/fabrics/deployTermFactory.ts`)

Selects the Rholang term set for a profile: the `Deploy/factory/index.ts` terms for
`SCALA`, the `Deploy/factory/rust.ts` terms for `RUST`.

```ts
createDeployTermFactory(profile: NodeApiProfile): IDeployTermFactory
```

Both fabrics `switch` over `NodeApiProfile` with no `default` clause, so adding a
profile without handling it fails to compile. Unlike the adapter fabric, this one
returns module-level constant tables of function references — there is nothing to
construct or cache.

### Storage fabric (`src/fabrics/storage.ts`)

Selects `BrowserStorage` or `NodeStorage` for the current environment — see the
storage section of `DOMAINS.md`.

```ts
interface IStorageFabricOptions {
    browserStorageName?: string;
    nodeStorageDir?: string;
}

storageFabric(options?: IStorageFabricOptions): ITableService<ITableRecord>
```

`runtimeStorageFabric` binds the wallet runtime to a single driver.
`persistedStorageFabric` lets standalone backup operations select another
driver explicitly and reuses the runtime driver when the location is omitted.

### Network fabric (`src/fabrics/network.ts`)

Builds a validated `INetworkRecord` for a network write, without touching the
registry or storage.

```ts
createNetworkConfigSnapshot(config: INetworkConfig): IResolvedNetworkConfig
createNetworkRecord(payload: ICreateNetworkRecordPayload): INetworkRecord        // { name, config, networks }
createUpdatedNetworkRecord(payload: IUpdateNetworkRecordPayload): INetworkRecord // { record, update, networks }
```

`createNetworkConfigSnapshot` is the one place where a missing
`nativeTokenDecimals` becomes `NATIVE_TOKEN_DECIMALS_AMOUNT` (8). It copies the
config and freezes the copy, so a record never shares an object with the caller
and readers take `config.nativeTokenDecimals` directly, without a fallback.
`NetworkConfigProvider` uses it for the built-in networks, restored custom
networks and every write. The 8-decimal fallback stays until Dev and DevNet run
the Rust node with 18 decimals (`TODO`).

`createNetworkRecord` validates the endpoint URLs (`allowEmpty: false`), the
`nodeApiProfile`, `nativeTokenDecimals`, and name and config uniqueness against
`networks` (on the snapshot, so a missing precision and an explicit 8 are the
same network), then returns a custom record with a generated id.
`createUpdatedNetworkRecord` refuses a built-in record, validates whatever the
update carries, merges it into the current record (an absent or `undefined`
`nodeApiProfile` or `nativeTokenDecimals` keeps the stored one), and checks
uniqueness against every other network.

The fabric is what makes `NetworkManager` writes transactional: the full record
exists and is valid before anything is written, so the storage write is the only
step that can still fail, and the registry is updated only after it succeeded.

### Transaction reservation fabric (`src/fabrics/transactionReservation.ts`)

The single place that shapes an `ITransactionReservation`, so `ReservationAdapter`
never assembles the record inline. It also owns both directions of the storage
serialization boundary.

```ts
TransactionReservationFabric.create(payload: TWithNativeTokenDecimals<TCreateTransactionReservationPayload>, id?: string): ITransactionReservation
TransactionReservationFabric.createTransfer(payload: TWithNativeTokenDecimals<ICreateTransferReservationPayload>, id?: string): ITransactionReservation
TransactionReservationFabric.createDeploy(payload: TWithNativeTokenDecimals<ICreateDeployReservationPayload>, id?: string): ITransactionReservation

TransactionReservationFabric.toCreatePayload(
    meta: TTransactionReservationMeta,
    account: Account,
    networkId: NetworkId,
    nativeTokenDecimals: number,
): TCreateTransactionReservationPayload

TransactionReservationFabric.toPendingTransaction(
    reservation: ITransactionReservation,
    viewerAddress: Address,
): Transaction

TransactionReservationFabric.toPrivateData(
    reservation: ITransactionReservation,
): ISerializedTransactionReservationPrivateData

TransactionReservationFabric.fromStorage(
    record: ITransactionReservationsStorageRecord,
    privateData: ISerializedTransactionReservationPrivateData,
): ITransactionReservation
```

The create payloads are a discriminated union on `kind`, so one entry point
covers both:

```ts
interface IReservationPayload {
    nativeTokenDecimals?: number; // TODO(next-major): required
    deployId: string;
    networkId: NetworkId;
    account: Account;
    pendingAmount: bigint;
    kind: TransactionReservationKind;
    gasCost?: bigint;
}

type TWithNativeTokenDecimals<T> = T & { nativeTokenDecimals: number };

interface ICreateTransferReservationPayload extends IReservationPayload {
    kind: "transfer";
    details: { to: Address; amount: bigint };
}

interface ICreateDeployReservationPayload extends IReservationPayload {
    kind: "deploy";
    term?: string;
}

type TCreateTransactionReservationPayload =
    | ICreateTransferReservationPayload
    | ICreateDeployReservationPayload;
```

`create` dispatches on `kind`; the two specific builders remain for the internal
`transfer` and `deploy` paths, which already know which one they are making. All
three take an optional `id`, defaulting to a fresh `generateRandomId()`. Passing
one is what makes an update **id-preserving**: the record is rebuilt from the new
payload without becoming a different reservation, so subscribers, storage keys,
and the caller's handle all stay valid.

`gasCost` is explicit rather than assumed. A transfer previously always reserved
`GasFee.MAX` and a deploy reported its entire `pendingAmount` as gas; a caller
that knows its real cost can now state it, and the defaults only apply when it is
omitted.

Every reservation carries the **precision of its network**,
`nativeTokenDecimals`. The builders take it as a required field
(`TWithNativeTokenDecimals`) and format `details.amount` and `details.gasCost`
with it instead of a fixed 8 decimals; the public input keeps it optional until
the next major, and `ReservationAdapter` fills a missing value from the
reservation network (`payload.networkId`) before it calls the fabric. The
precision is stored with the reservation, so a later change of the network
decimals does not reinterpret the atomic amounts it already holds.

`toCreatePayload` is the adapter between the public request shape
(`TTransactionReservationMeta`, which carries plain values) and the internal
payload (which carries a resolved `Account`, network id and precision). `Client`
uses it so the request coming from an integrator never has to contain SDK
objects.

`toPendingTransaction` renders a stored reservation as a `Transaction` for one
reader: `status` is always `"pending"` and `detectedBy` always `"manual"`, while
`type` is `"deploy"` for a deploy reservation and otherwise comes from
`resolveTransferType(details.from, viewerAddress)`; the transaction also carries
the reservation's `nativeTokenDecimals`, which `amount` and `gasCost` are
formatted with. This is the function that
replaced the embedded `transaction` field — the reservation stores facts, the
fabric renders a point of view.

`toPrivateData` drops the storage-owned fields (`id`, `networkId` — they live on
the record itself) and serializes `details.timestamp` into an ISO string, so
the payload survives `JSON.stringify` and an `IndexedDB` round trip.
`fromStorage` is its inverse: it recombines a stored record with its decrypted
private data and revives `details.timestamp` into a `Date`. Private data written
before reservations carried their precision has no `nativeTokenDecimals`;
`fromStorage` restores it with `NATIVE_TOKEN_DECIMALS_AMOUNT` (8), the precision
every reservation had then (`TODO`: drop once such reservations have expired and
Dev and DevNet run with 18 decimals).

### Deploy phlo fabric (`src/fabrics/deployPhlo.ts`)

Resolves the phlo values a deploy is signed and reserved with.

```ts
interface IDeployPhlo {
    phloLimit: number;
    phloPrice: bigint;
    maxPhloCharge: bigint; // phloLimit * phloPrice
}

createDeployPhlo(details: Pick<TDeployDetails, "phloLimit" | "phloPrice">, defaultPhloPrice: bigint, maxPhloLimit?: bigint | null): IDeployPhlo
```

`createDeployPhlo` applies the default limit and the given `defaultPhloPrice`
(the callers pass the node minimum and maximum from `NetworkSession`) once. The
default limit is `DEFAULT_PHLO_LIMIT`, or `maxPhloLimit` when that is lower; an
explicit limit is never changed. It
turns the price into a `bigint`, and computes the maximum phlo charge in
`bigint`, never through `Number`. A charge above `MAX_UINT256` throws
"createDeployPhlo: Maximum phlo charge exceeds uint256". It does not validate
the values: callers run `validatePhloSettings` (or `validateDeployPayload`)
with the bound of their node profile, the node minimum and the node maximum
first.

`TransactionService.signDeploy` uses it before reading the latest block, so an
overflow is refused without a network request. `ReservationAdapter` uses it to
compute a deploy's `pendingAmount` (the maximum phlo charge) and a transfer's
gas reserve (`NodeApiAdapter.getTransferGasReserve(maxPhloCharge)`), and passes
the resolved `phloLimit` / `phloPrice` to signing, so both come from one
snapshot of the phlo values. A deploy reserves exactly its signed budget, and so
does a transfer on `rust`; a transfer on `scala` reserves `GasFee.MAX`
(250000) while it is signed with a default budget of `500000 * minimum phlo
price`.

### Client fabrics (`src/fabrics/client/`)

Composition helpers for `Client`.

```ts
registerEventDispatcher(
    eventBus: IClientEventSource,
    eventDispatcher: IClientEventDispatcher,
): TUnsubscribe
```

Adapts the legacy callback object to the event bus. It walks
`IClientEventDispatcher`, and for each method that is actually present subscribes
a bound listener to the matching `ClientEvent`, collecting the unsubscribes into
one combined `TUnsubscribe`. Absent callbacks register nothing, and binding keeps
`this` intact for dispatchers implemented as class instances.

`Client.create` calls it when `eventDispatcher` is supplied, so the dispatcher
and any `getEventBus()` subscriber are the same mechanism and see the same
events.

Reservation-adapter composition used to live here too, as
`createReservationAdapter`. It is gone: `ReservationAdapterManager` now owns
adapter creation and the change notification itself (see
[SERVICES.md](SERVICES.md#reservationadaptermanager-srcservicesreservationadaptermanagerindexts)).
