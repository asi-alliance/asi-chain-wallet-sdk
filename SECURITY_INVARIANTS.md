# Security Invariants

This document defines the intended security guarantees for `asi-chain-wallet-sdk`.

## 1. Key Handling Invariants

1. Private key material must never be logged in plaintext.
2. Signing operations must keep decrypted key lifetime as short as possible.
3. Key buffers should be zeroized after signing usage when feasible.
4. Raw key export must be disabled by default and only enabled explicitly for legacy migration.
5. SDK APIs should prefer capability-based signing over raw key export.

### 1a. Signing Session Invariants

1. An unlocked signing session holds the decrypted secret only in volatile
   in-memory state; it is never persisted.
2. Session lifetime is bounded and fixed: it is set at unlock time
   (`autoLockMs`, default 15 min) and is not extended by later activity. No
   configuration may produce an unbounded session: a non-positive `autoLockMs`
   must disable session holding (password on every signature), never disable the
   timer.
3. Auto-lock and explicit `lock()` must clear the session timer, zeroize
   in-memory key bytes, and drop the resolved data key held by the session.
4. When there is no active session and no password is supplied, the signing
   path must fail closed (`WalletLockedError`) rather than sign.
5. The session policy is configurable; `every-signature` disables session
   holding entirely and requires the password for each signature.
6. A lock must beat a concurrent unlock. An unlock that finishes after the
   session was released must discard and zeroize the secret it decrypted rather
   than install it, and must report `WalletOperationCancelledError`. This is
   enforced by the session generation counter, which `release()` bumps
   unconditionally and `hold()` verifies.
7. Holding a wallet open in memory and holding its signing session are separate
   states. Closing a wallet must always release its session first; releasing a
   session must never require closing the wallet.

### 1a-1. Keyfile Invariants

1. Exporting a wallet keyfile must never decrypt the signing secret. The stored
   ciphertext is copied into the keyfile as-is.
2. A wallet keyfile must be refused before serialization when the supplied
   password does not match the wallet.
3. The account list inside a wallet keyfile must be encrypted, so a keyfile
   discloses neither key material nor the number and derivation indexes of the
   wallet's accounts.
4. Importing a wallet keyfile must re-encrypt the secret locally with a newly
   generated data key and fresh salts. The exporting side's ciphertext must never
   become the local at-rest ciphertext.
5. A keyfile must be validated before use: envelope type, version, wallet type,
   and both encrypted sections. A decrypted secret whose shape contradicts the
   declared wallet type must be rejected. The decrypted account list must be
   bounded and semantically valid before any key is derived from it: a limited
   number of accounts, bounded non-blank names, HD indexes inside the BIP-32
   non-hardened range, and no index on a private-key account.
6. A failed decryption and a malformed file must surface as distinct errors, so a
   wrong password is never reported as a corrupt file or the reverse.
7. Account keyfiles must contain no key material and must never be accepted as a
   wallet keyfile.

### 1a-2. Persisted Storage Backup Invariants

1. The backup password protects all exported data tables. Already encrypted
   wallet secrets and reservation payloads remain encrypted throughout backup
   and restore.
2. Restore must validate the dump format, authenticated schema fields, and
   decrypted table records before writing data. Only empty storage can receive
   a restore.
3. Export, restore, and clear must exclude concurrent SDK storage writes to the
   selected database. A failed restore rolls back its own writes there. Startup
   must refuse a database with an unfinished restore marker.
4. An explicit backup location scopes all table and schema metadata access to
   that database. It cannot change the database bound to the wallet runtime.

### 1b. Key Fingerprint Invariants

1. A key fingerprint must be derived only from public material: `sha256` of the
   public key for a private-key signer, `sha256(publicKey || chainCode)` of the
   node at the root HD path for an HD signer. The legacy HD formula over the
   master node is kept only to recognize signers stored by `v2.0.0` and earlier.
2. A fingerprint must never be reversible to key material and must never be
   derived from, or stored alongside, a plaintext secret or seed. Any seed
   materialized to compute one must be zeroized before returning.
3. Fingerprints are persisted in plaintext by design, so duplicate detection can
   run while every wallet is closed. Nothing else may be inferred from them.
4. Duplicate detection must reject a wallet or account whose fingerprint already
   exists, and must do so without decrypting stored secrets.
5. An HD wallet's identity must include its root HD path. Accounts from a keyfile
   must never be merged into a stored wallet whose root path differs, because
   that wallet would derive, show, and sign for different keys than the keyfile
   declares.

## 2. Storage Invariants

1. Vault data persisted to browser storage must remain encrypted at rest.
2. Decryption requires the correct user password, either directly or through the
   active session it unlocked.
3. Locking the vault must clear unlocked in-memory wallet/seed collections.
4. Storage adapters must be explicit about environment assumptions.
5. Non-secret user data persisted per signer (transaction reservations) must be
   encrypted with that signer's data key, never with the signing secret and never
   in plaintext.
6. Reading or writing that data must fail closed (`WalletLockedError`) when there
   is neither an active session nor a supplied password.
7. Teardown must not race persistence. `close()` and `clearPersistence()` must
   invalidate in-flight work and then drain it under a bounded timeout before
   clearing storage, so an operation started before a logout cannot write after
   it.
8. A wallet whose creation or opening completes after a teardown must be
   discarded and locked instead of being published into post-teardown state.
9. A closed `Client` must stay closed: state-changing methods must fail with
   `DomainClosedError` rather than partially operate on released resources.
10. Destructive lifecycle actions (`clearPersistence`, `removeWallet`) must be
    exclusive: new operations are refused (`OperationsSuspendedError`) while
    they run, and operations already in flight are drained before storage is
    touched.
11. Removing a wallet must remove everything persisted for its signer, including
    its transaction reservations.
12. A wallet whose setup fails after it was loaded (session hold, reservation
    restore) must be locked and removed from the client, not left half-published.

### 2a. Storage Schema Invariants

1. Persisted data carries a schema version. Compatibility must be verified before
   any other table is opened or created, so an SDK that cannot read the current
   schema never modifies it.
2. Storage written by a newer SDK build must be refused, never rewritten or
   downgraded.
3. Every migration must take a backup first and must restore it on failure,
   including dropping tables the migration created.
4. A migration that fails and rolls back successfully must leave storage readable
   by the previous build.
5. A failed rollback must be recorded persistently and must permanently block
   further automatic migration of that storage.
6. An interrupted migration must never resume on an unknown or non-resumable
   state.
7. Every schema error must report whether storage is still intact, so an
   integrator can distinguish "update the SDK" from "restore from an export".
8. The schema metadata table must be excluded from migration backups and rollback
   cleanup, so the bookkeeping survives the operation it describes.

### 2a-1. Decrypted Payload Invariants

1. A successful decryption proves the password, not the content. Every decrypted
   payload must be validated against its expected structure before it is used.
2. A stored secret must be validated as usable key material — a private key
   inside the secp256k1 range, or a valid mnemonic with a parseable BIP-44 root
   path — before it reaches the signer.
3. Byte arrays reconstructed from persisted JSON must have every element checked
   as an integer in `0 … 255`, and an index-keyed object must carry contiguous
   ordered keys, so a tampered record cannot decode into different bytes than it
   declares.
4. A ciphertext envelope must be structurally checked before decryption: the
   version must match the profile, and the salt, IV, and ciphertext must decode
   and have admissible lengths.
5. A payload that decrypts but fails any of the above must surface as corrupted
   data, never as an invalid password. The two have different remedies and must
   stay distinguishable.
6. A vault whose stored records cannot all be read must fail loudly rather than
   loading the subset that happens to parse.

### 2b. Account Removal Invariants

1. A wallet must never be left with zero accounts. Removing the last account of
   an HD wallet must be refused.
2. Account removal must be refused on private-key wallets, whose single account
   is the wallet itself; removing the wallet is a separate, explicit operation.
3. An account with an operation in progress must not be removed. Every
   account-scoped operation registers the account for its duration, and removal
   is refused with `AccountBusyError` while any holder remains, so a transfer,
   deploy, or reservation action cannot have its account deleted underneath it.
4. Removing an account must not disturb the other accounts of the wallet. There
   is no active-account state to reassign: each operation names its account
   explicitly, so a removal elsewhere in the list cannot redirect a signature.
5. Hiding an HD account must preserve its identity and derivation index. The
   root account, the last visible account, and busy accounts must stay visible.
   A hidden account must be unhidden before it can be used for signing.

## 3. Deploy Integrity Invariants

1. User-controlled strings interpolated into deploy terms must be escaped.
2. Address inputs must pass checksum-aware validation before transfer/build.
3. Amount inputs must be validated as positive before deploy creation.
4. Imported private keys must be validated for length and secp256k1 range before
   a wallet is created from them, so an unusable key is refused up front rather
   than at signing time.
5. Node-supplied amounts must be parsed strictly. A balance that cannot be read
   or parsed must surface as `BalanceUnavailableError`, never as `0`, so an
   unreachable node is never mistaken for an empty account.
6. Integer values in node and indexer responses must survive JSON parsing without
   precision loss, so an amount is never silently rounded before it is used.
   Response pre-processing must run in linear time, so a crafted response cannot
   stall the client through regex backtracking.
7. A derivation path must be canonical and in range before it is used to derive a
   key: the BIP-44 purpose fixed, `coinType` and `account` hardened, `change` and
   `index` not hardened, every component an integer within the BIP-32 range and
   written without leading zeros. Two different strings must never derive the
   same key.
8. Deploy payload validation must sit at the signing boundary, not at each entry
   point. A non-empty term, a phlo limit within the positive safe integer range
   and not above the node maximum (not checked when the node does not report
   one), a
   phlo price from the node minimum (1 when the node does not report one) up to
   the bound of the node API profile (the positive safe
   integer range on `scala`, uint256 on `rust`), a maximum phlo charge within
   uint256, and a non-blank shard id must be established before a deploy is
   hashed and signed, so no caller can reach the signer with a payload that was
   validated by a different rule or not at all. Amounts, prices and the maximum
   phlo charge are computed in `bigint`, and no amount or price outside the
   exact integer range is converted through a floating-point `Number`: the only
   such conversion is the price signed as a JSON number on `scala`, which is
   bounded by `Number.MAX_SAFE_INTEGER`. The deprecated `toAtomicAmount` still
   accepts a `number` input; `toExactAtomicAmount` takes a string only.
9. Signing a deploy without submitting it must be held to the same rules as
   submitting one: the same payload validation, the same session or password
   requirement, and the same account addressing. A returned signed payload is a
   spendable authorization, so a sign-only path must never be the cheap way
   around a check that the submitting path performs.
10. The bytes that are signed must be the bytes the node of the current profile
    verifies: the price bound, the signed price format and the serialization
    come from one node API adapter, resolved once per signature, and the default
    and lower bound of the price and the upper bound of the limit come from one
    status read of the `NetworkSession` of the same network. The gas a
    reservation locks comes from the adapter of the same network: an ordinary deploy
    reserves exactly its signed budget (`phloLimit * phloPrice`), and so does a
    transfer on `rust`, both computed from the same snapshot of phlo values that
    is signed. A transfer on `scala` reserves the fixed `GasFee.MAX` estimate
    instead of its signed budget.
11. Validator calls require Rust. The signing account determines the validator.
    Only the SDK's fixed bond and withdrawal terms may be signed by these
    methods. The bond literal and reserve use the same positive uint256
    `bigint` stake. Withdrawal has no amount.

### 3a. Reservation Invariants

Reservations gate the available balance, so a defect here overspends an account
rather than merely displaying the wrong number.

1. A reservation must lock at least what the operation it stands for will spend:
   the reserved amount must cover the transfer amount plus its gas cost.
2. Reserved and requested amounts must be positive, and gas cost must be
   non-negative and never exceed the amount reserved.
3. A recipient address must pass full checksum-aware validation before a
   reservation is written, not only before a transfer is signed.
4. One deploy may hold at most one reservation per network.
5. Concurrent actions touching the same account's funds, the same deploy, or the
   same reservation must be serialized or refused, never interleaved — two
   balance checks must not both pass against the same funds.
6. Clearing a network's reservations and writing a reservation on that network
   are mutually exclusive. Network cleanup must hold an exclusive scope, and the
   methods that perform it must refuse to run outside one.
7. A reservation may be rewritten or removed only while its confirmation watcher
   and expiration timer are suspended, so an asynchronous release cannot race a
   write.
8. A reservation must not be moved to another account or another network by an
   update; identity is fixed at creation.
9. Reserving the entire available balance must be permitted; reserving beyond it
   must not.
10. A reservation for a deploy the SDK submits must be persisted before the
    deploy is sent, so a crash during submission cannot unlock funds that may
    already be spent.
11. A reservation may be released on a failed submission only when the deploy
    provably did not land: an explicit refusal by the node, or a submission
    cancelled before anything was sent. An unknown outcome, including an
    acceptance that does not name the signed deploy, must keep the funds locked
    until confirmation, a verdict or expiry. The SDK must never resend a
    refused deploy on its own; a retry is a new signed deploy started by the
    caller.
12. A wallet must not restore its reservations while one of its own submissions
    is still in flight; reopening must wait for it, and refuse after a bounded
    timeout rather than restore a stale picture.
13. After a successful submission, a reservation may be released only by
    confirmation, by a terminal verdict of the node (`Rejected`, `Expired`,
    `Failed`) or by its expiry. A validator answer alone must never confirm a
    deploy, and a validator `Failed` must wait for the observer. A watch
    timeout or a polling error must keep the funds locked.
14. A failing consumer callback must not block a release: watch and
    reservation callbacks are isolated, and a release is reported as successful
    only after the stored record was deleted.
15. A validator bond must reserve the stake plus its signed maximum phlo
    charge in one encrypted record before submission. Check the uint256 sum
    and available balance before signing. Withdrawal reserves just the charge.
    Only the charge counts as gas cost for either operation.
16. Finalization and the PoS decision are independent. Read the signed deploy's
    channel only at the observer-confirmed block on the original network.
    Require a matching block hash in the channel response. An explicitly
    unfinalized block or malformed execution flags invalidate that inclusion.
    Execution errors and missing or ambiguous replies must never count as
    acceptance. Reading or retrying the decision must never submit a deploy,
    delay release, or recreate a released reservation.

## 4. Recovery Invariants

1. Methods that generate mnemonics must return recovery material to callers.
2. SDK changes must not silently break deterministic wallet recovery flows.

## 5. Error Reporting Invariants

1. No SDK error may surface without a readable message. A caught non-`Error`
   value, or an upstream failure that reports nothing, must still name the
   subsystem that failed.
2. Distinct failure causes must be distinct types. A wrong password, corrupted
   data, an unsupported encryption version, a storage failure, and an upstream
   API failure must not collapse into one error a caller has to disambiguate by
   matching message strings.
3. A boolean password check may return `false` only for an actual password
   failure. Any other error must propagate, so a damaged vault is never reported
   as a typo.
4. Error messages must not carry secret material, including in the `reason` and
   `details` fields that wrap an upstream cause.

## 6. Documentation Invariants

1. Security-relevant documentation must match runtime implementation.
2. Crypto settings in docs and code must remain consistent.
3. Security policy and threat model must be present and updated with material changes.
