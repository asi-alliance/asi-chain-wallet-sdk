# Threat Model: asi-chain-wallet-sdk

Date: 2026-03-19

## 1. Security Objectives

1. Prevent unauthorized signing and key disclosure.
2. Preserve integrity of deploy payload construction.
3. Protect encrypted vault data at rest.
4. Minimize misuse risk from SDK API boundaries.

## 2. Assets to Protect

1. Private keys and mnemonic phrases.
2. Password-derived encryption material.
3. Per-signer data keys, which encrypt non-signing user data at rest
   (transaction reservations) and are themselves stored password-encrypted.
4. Signed deploy payloads before submission. `Client.signDeploy` hands such a
   payload to the integrator, so it also crosses the SDK boundary: it carries no
   key material, but it is a spendable authorization for the account that signed
   it, and anything that can replay or alter it before submission spends those
   funds.
5. Wallet metadata and vault contents stored in browser storage.
6. Key fingerprints stored in plaintext. These are one-way hashes of public
   material and are not confidential, but they do link stored records to a key
   pair, so they are listed here as metadata rather than as secrets.
7. Exported wallet keyfiles. They carry the encrypted signing secret and an
   encrypted account list, so a keyfile is exactly as sensitive as the vault it
   came from once its password is known.

## 3. Trust Boundaries

1. Browser runtime and JavaScript context (untrusted by default).
2. Local persistence boundary (`IndexedDB` in the browser, `node-persist` in Node).
3. Node/indexer HTTP endpoints.
4. Integrator application code using this SDK.

## 4. Adversary Model

1. Web attacker able to inject script via XSS in host application.
2. Malicious browser extension with DOM/script visibility.
3. Malicious or compromised RPC/indexer endpoint.
4. Supply-chain attacker via dependencies.
5. User-input attacker attempting deploy string manipulation.

## 5. In-Scope Threats

1. Secret leakage through logs/errors/debug tooling.
2. Injection in deploy term construction.
3. Weak or incorrect input validation (addresses, amounts, imported private keys).
4. Offline brute-force attempts on stolen ciphertext.
5. Recovery failure due mnemonic-handling defects.
6. State races around lock and logout: an unlock or a wallet publication that
   completes after the user locked, closed, or logged out, and persistence writes
   landing after a `clearPersistence`.
7. A hostile or faulty node answer being read as valid state, in particular an
   unreadable balance being treated as zero funds, or a large integer amount
   being rounded during JSON parsing.
8. Malicious or corrupted keyfiles supplied as import input: malformed
   structure, a secret contradicting the declared wallet type, or crafted
   account lists.
9. Offline attacks on an exported keyfile, which travels outside the app's
   storage boundary and is only as strong as its password.
10. Storage schema confusion: data written by a different SDK build being read or
    rewritten under the wrong assumptions, or a migration interrupted mid-way
    leaving partially converted data.
11. Tampered ciphertext at rest: a stored record edited so that it still decrypts
    under the user's password but decodes into different key material, a
    different derivation path, or a reservation for a different amount.
12. Reservation manipulation: an under-covering or duplicated reservation letting
    an account spend past its balance, or two concurrent reservation actions both
    passing a balance check against the same funds.
13. Non-canonical derivation paths: two different path strings resolving to the
    same key, or a component overflowing into the hardened range, so a wallet
    derives keys the user did not intend.
14. Failure-mode confusion: a damaged vault being reported as a wrong password,
    which sends the user into an endless retry instead of a restore.
15. Wallet identity confusion: keyfile accounts from one root HD path being
    merged into a stored wallet on another, so the UI shows addresses the wallet
    does not sign for.
16. Lost or stale reservations around a submission: a crash or a reload while a
    deploy is in flight dropping the lock on funds that may already be spent, or
    a reopened wallet restoring reservations that a running submission is about to
    change.
17. Algorithmic complexity in response handling: a crafted node response that
    drives a backtracking regex into quadratic time and stalls the client.

## 6. Out-of-Scope / Assumptions

1. Full host-device compromise outside browser threat controls.
2. Physical access attacks on unlocked user devices.
3. Integrator applications that disable baseline web security controls.

## 7. Controls and Mitigations

Current controls:

1. WebCrypto (`AES-GCM`, `PBKDF2`) for encryption.
2. Modern secp256k1 signing path (`@noble/secp256k1`).
3. Vault lock/unlock flow with encrypted-at-rest storage.
4. Bounded in-memory signing sessions: the decrypted secret is held only for a
   fixed, configurable auto-lock window and is zeroized on lock/expiry; the
   signing path fails closed (`WalletLockedError`) when locked. No setting
   produces an unbounded session: a non-positive `autoLockMs` disables sessions
   instead.
5. Key separation for stored user data: transaction reservations are encrypted
   with a per-signer data key rather than the signing secret, so persistence code
   never touches key material that can sign.
6. Cancellation on lock: the signing session carries a generation counter, so an
   unlock that resolves after a lock zeroizes its secret and fails with
   `WalletOperationCancelledError` instead of silently reopening the wallet.
7. Bounded teardown: `close()` and `clearPersistence()` invalidate in-flight work
   and drain it under a timeout before clearing storage, and a wallet published
   after that point is discarded rather than exposed. `clearPersistence()` and
   `removeWallet()` also refuse new operations while they run.
8. Fail-closed reads: unreadable or unparsable balances raise
   `BalanceUnavailableError` instead of collapsing to zero, so a hostile or
   unreachable node cannot present an account as empty.
9. Duplicate rejection without decryption: wallets and accounts are matched on
   one-way key fingerprints, so re-importing a stored secret is refused while
   everything remains locked. The HD fingerprint covers the root HD path, so
   keyfile accounts are only merged into a wallet that derives the same keys.
10. Keyfile boundary validation: structure, envelope type, and version are
    checked before decryption, and the decrypted secret is cross-checked against
    the declared wallet type. The decrypted account list is bounded in size and
    checked account by account (name, index range, index per wallet type) before
    any key is derived. Export never decrypts the secret, and import re-encrypts
    it locally with a fresh data key.
11. Version-gated storage: compatibility is asserted before any table is opened,
    migrations run under backup and rollback, and an unrecoverable state is
    reported with `isStorageIntact: false` rather than being migrated on a guess.
12. Precision-preserving response parsing: unsafe integer literals are quoted
    before `JSON.parse`, so chain amounts are never silently rounded in transit.
    The scan is linear in the response length, so no response can stall it.
13. Validation after decryption: a decrypted secret must be usable key material
    (secp256k1 range, or a valid mnemonic with a canonical BIP-44 root path) and
    a decrypted reservation must match its declared structure, or the record is
    rejected as corrupted. Byte arrays rebuilt from stored JSON are checked
    element by element, and index-keyed objects must carry contiguous ordered
    keys, so tampering cannot change the decoded bytes.
14. Envelope checks before decryption: version, salt length, IV length, and a
    ciphertext at least as long as its authentication tag are verified first, so
    a corrupted payload is reported as corrupted rather than as a wrong password.
15. Canonical derivation paths: the BIP-44 purpose is fixed, `coinType` and
    `account` must be hardened, `change` and `index` must not be, and every
    component must be an in-range integer with no leading zeros.
16. Reservation invariants enforced at the boundary: the reserved amount must
    cover the transfer plus gas, recipients are checksum-validated, one deploy
    holds at most one reservation per network, and a per-network reader/writer
    lock serializes reservation writes against each other and against network
    cleanup. A reservation is persisted before its deploy is submitted and is
    released on a failed submission only when the node explicitly refused it
    (an unknown outcome keeps it, and the SDK never resends a refused deploy);
    after submission only confirmation, a terminal verdict of the node or
    expiry releases it, never a watch timeout. Reopening a wallet waits for its
    in-flight submissions before restoring.
17. Typed failures: decryption, storage, and API errors carry machine-readable
    codes and structured fields, and a password check reports `false` only for an
    actual password failure.
18. Validation at the signing boundary: term, phlo limit, phlo price, and shard id
    are checked where the deploy is signed rather than at each entry point, so
    submitting a deploy, transferring, and signing without submitting are all held
    to one rule. The phlo price may not be below the minimum the node reports, so
    a deploy the node would refuse for its price is not signed; the phlo limit
    may not be above the maximum the node reports, for the same reason. The phlo price
    bound and the serialization follow the node API
    profile (int64 price on `scala`, uint256 price on `rust`), the maximum phlo
    charge is bounded by uint256 and computed in `bigint`, and no amount or price
    outside the exact integer range is converted through a floating-point
    `Number` (the price signed as a number on `scala` is bounded by
    `Number.MAX_SAFE_INTEGER`), so a wide value cannot be signed as a different
    one.
19. Explicit account targeting: operations name their wallet and account instead
    of mutating a shared "active account", so concurrent operations cannot
    redirect each other's signature, and an account is registered as busy for the
    duration of its operation, which blocks its removal mid-flight.
20. Validator operations use the signing account and fixed Rust terms.
    A bond locks the exact stake plus its signed fee budget. The SDK reads
    the PoS decision from the original observer at the finalized block to
    avoid confusing an earlier fork or a different network with acceptance.
    This relies on the configured observer reporting chain state honestly.

Planned/required controls:

1. Remove secret-bearing logs in all SDK runtime paths.
2. Escape and validate deploy interpolation inputs.
3. Strengthen address checksum validation.
4. Enforce safer signing boundaries to avoid raw key exposure.
5. Align crypto docs and runtime profile with versioned migration notes.

## 8. Residual Risk

Even with encryption-at-rest, browser XSS remains a major risk vector for wallet SDK consumers.  
An active signing session widens this window: while unlocked, the decrypted secret is reachable in memory, so integrators should keep `autoLockMs` conservative (or use `every-signature`) for high-risk contexts.  
Security posture depends on both SDK controls and host-app hardening (CSP, trusted rendering, extension awareness).
