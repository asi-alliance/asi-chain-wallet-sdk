# Crypto Profile

This document defines the current cryptographic profile used by `asi-chain-wallet-sdk` and the migration expectations for encrypted payload formats.

## 1. Wallet/Vault Encryption Profile

- Format version: `2`
- Cipher: `AES-GCM`
- Key size: `256` bits
- KDF: `PBKDF2`
- Hash function: `SHA-256`
- PBKDF2 iterations: `100_000`
- Salt length: `16` bytes
- IV length: `12` bytes
- Authentication tag length: `16` bytes (AES-GCM default)
- Source of truth: `src/services/Crypto/index.ts`

### 1-1. Decryption Preconditions

Checked before the key is derived, so a malformed payload is never attributed to
a wrong password:

- the payload `version` must equal the profile version, otherwise
  `UnsupportedEncryptionVersionError` carrying both versions;
- `salt` must base64-decode to exactly the salt length;
- `iv` must base64-decode to exactly the IV length;
- `data` must base64-decode to at least the authentication tag length, since a
  shorter AES-GCM payload cannot contain its own tag.

Each failure raises `CorruptedDataError` naming the field. Only after all of them
pass is `deriveKey` called, and a failing `crypto.subtle.decrypt` at that point
has exactly one meaning: the password is wrong (`InvalidPasswordError`). A
WebCrypto failure inside `deriveKey` itself raises `KeyDerivationError`.

### 1-2. Post-Decryption Validation

Decryption authenticates the ciphertext against the derived key; it says nothing
about the plaintext being what the caller expects. Every decrypted payload is
parsed and structurally validated before use:

- a stored signer secret must be either a private key that decodes to exactly
  `PRIVATE_KEY_LENGTH` valid bytes inside the secp256k1 scalar range, or a valid
  BIP-39 mnemonic together with a `rootHDPath` that parses as a canonical BIP-44
  path;
- byte arrays reconstructed from persisted JSON are checked element by element
  (integers `0 … 255`), and an index-keyed object must carry contiguous ordered
  keys, so the decoded bytes cannot differ from what the record declares;
- a stored reservation must match its serialized structure, including
  serialized decimal amounts, a parseable timestamp, and, when present, a native token
  precision that is an integer from `0` to `18`.

A failure raises `CorruptedDataError`, never `InvalidPasswordError`.

- Source of truth:
  - `src/services/Crypto/index.ts`
  - `src/utils/guards/domain.ts`
  - `src/utils/codec/index.ts`

## 1a. Data Key Profile

- Purpose: encrypt non-signing user data at rest (currently transaction
  reservations) without exposing the signing secret to persistence code.
- Generation: `32` random bytes from `crypto.getRandomValues`, base64-encoded.
- Storage: kept per signer as `encryptedDataKey`, encrypted with the wallet
  password under the profile in section 1.
- Usage: the decrypted data key is the passphrase input to the same
  `AES-GCM` + `PBKDF2` profile when encrypting reservation payloads, so stored
  ciphertext carries its own `salt` / `iv` / `version` like any other payload.
- Availability: resolved through `Signer.resolveDataKey` — an active signing
  session holds it, otherwise the wallet password decrypts it on demand.
- Source of truth:
  - `src/services/Crypto/index.ts`
  - `src/fabrics/signer.ts`
  - `src/domains/Signer/index.ts`

## 1a-1. Wallet Keyfile Profile

- Format version: `1` (`ASI_WALLET_KEYFILE_VERSION`); import rejects any other
  version.
- Envelope: `{ version, type, timestamp }`, where `type` is a `KeyfileTypes`
  member — `asi-wallet-keyfile` (restorable) or `asi-account-keyfile` (a public
  descriptor with no key material).
- Secret: the signer's existing `encryptedSecret`, copied unchanged. Export never
  decrypts it, so no plaintext key exists during export.
- Account list: encrypted with the wallet password under the profile in
  section 1. An HD export stores an object containing `accounts` and
  `nextDerivationIndex`. Hidden entries carry `hidden: true`. Import also
  accepts the legacy account array and reconstructs the HD derivation counter
  from the declared indexes and root path.
- Import: the decrypted secret is re-encrypted locally through the normal signer
  fabric, producing a new signer id, new salts, and a **newly generated data
  key**. The exporting side's ciphertext is never adopted as local at-rest data.
- Password handling: verified against the wallet before export; a failed decrypt
  on import is reported separately from a malformed file.
- Source of truth:
  - `src/services/KeyfileSerializer/index.ts`
  - `src/services/ExportKeyfileService/index.ts`
  - `src/services/ImportKeyfileService/index.ts`
  - `src/fabrics/signer.ts`

## 1a-2. Persisted Storage Dump Profile

- Format `asi-wallet-storage-dump`, version `1`. The backup password encrypts
  the data tables using the password-based profile in section 1. Existing
  signer and reservation ciphertext is copied as stored.
- The encrypted payload includes the schema version and interrupted-migration
  marker. Import checks these against the outer header. The envelope also
  carries the dump format, version, and creation time.
- Restoring storage preserves the wallets' existing encryption and passwords.
  The caller chooses the destination separately from the dump.
  See [Persisted storage backups](docs/SERVICES.md#persisted-storage-backups).

## 1b. Key Fingerprint Profile

- Purpose: recognize that a secret is already stored, without decrypting
  anything, so duplicate wallets and accounts can be refused while every wallet
  is closed.
- Hash function: `sha256` (from `@noble/hashes`), hex-encoded.
- Private-key / account input: the `secp256k1` public key.
- HD signer input: `publicKey || chainCode` of the BIP-32 node at the wallet's
  **root HD path** (`m/44'/coinType'/account'/change`, without the account index).
  Hashing a derived node rather than the seed keeps nothing recoverable in the
  value; the seed is zeroized in a `finally`. Including the root path keeps one
  mnemonic on two root paths from colliding, while all accounts of one wallet
  share the value.
- Legacy HD input (`v2.0.0` and earlier): the BIP-32 **master** node's
  `publicKey || chainCode`, independent of the root path. Still computed to
  recognize signers stored by those versions, and replaced with the current value
  the next time such a wallet is opened. Scheduled for removal in the next major
  release.
- Storage: plaintext field on the signer and account records, next to the
  encrypted payload. It is public-material-derived and one-way, so it discloses
  nothing the chain does not already expose.
- Not a KDF and not a secret: it never participates in encryption, signing, or
  key derivation.
- Source of truth:
  - `src/services/KeyFingerprint/index.ts`
  - `src/services/LegacyFingerprint/index.ts`
  - `src/fabrics/signer.ts`
  - `src/domains/Account/index.ts`

## 2. Address Derivation Profile

- Public key curve: `secp256k1`
- Public key hash: `keccak256`
- Address checksum hash: `blake2b` (first 4 bytes / 8 hex chars)
- Encoding: base58
- Source of truth:
  - `src/services/Wallets/index.ts`
  - `src/utils/validators/domain.ts`

## 2a. Key Derivation Path Profile

- Standard: BIP-32 / BIP-39 / BIP-44
- Path shape: `m/44'/coinType'/account'/change/index`
- Purpose: fixed at `44'`
- Hardening: `coinType` and `account` must be hardened; `change` and `index` must
  not be
- Component range: integers in `0 … 2^31 - 1`, with `change` restricted to `0`
  or `1`
- Canonical form: each component is decimal with no leading zeros, no sign, and
  no surrounding whitespace, so one key has exactly one path string
- Source of truth:
  - `src/domains/Bip44Path/index.ts`
  - `src/services/KeyDerivation/index.ts`

The range bound is a security property, not a formatting preference: a component
above `2^31 - 1` overflows into the hardened index space, and the derived key
would not be the one the path string names.

## 3. Signing Profile

- Signature scheme: `secp256k1`
- Deploy digest hash: `blake2b-256`
- Private key validation: imported keys must be `32` bytes and within the
  `secp256k1` scalar range (`@noble/secp256k1` `isValidPrivateKey`) before a
  wallet is created from them.
- Key-handling boundary:
  - Raw key export is disabled by default.
  - Signing uses scoped decrypted-key callbacks with post-use zeroization.
  - Decrypted-key lifetime is either ephemeral (per-signature, when no session is
    held) or bounded by an in-memory signing session with a fixed, configurable
    auto-lock window; locking/expiry clears and zeroizes the session secret. The
    window is always finite: an omitted `autoLockMs` means 15 minutes, and a
    non-positive one disables the session instead of making it unbounded.
  - The session is a distinct object with a generation counter, so an unlock that
    completes after a concurrent lock zeroizes its secret and is cancelled rather
    than installed.
- Deploy signing:
  - The signed digest is `blake2b-256` over the protobuf-serialized `DeployData`,
    whose `validAfterBlockNumber` and `timestamp` are filled in by the SDK from
    the current chain head rather than by the caller.
  - The protobuf layout follows the node API profile of the current network:
    `scala` writes the phlo price as int64 in field 7 (classic layout), `rust`
    writes it as exactly 32 unsigned big-endian bytes in field 15 and leaves
    field 7 out (uint256 layout, Rust node API #881). The same payload therefore
    has a different digest per profile, and a signature made for one profile does
    not verify on the other.
  - The payload is validated before it is hashed: non-empty term, phlo limit
    within the positive safe integer range and not above the node maximum
    (`maxPhloLimit` of the same `/api/status`, not checked when it is not
    reported), phlo price from the node minimum
    (`minPhloPrice` of the validator's `/api/status`, 1 when it is not reported)
    up to the bound of
    the profile (`Number.MAX_SAFE_INTEGER` on `scala`, `2^256 - 1` on `rust`),
    a maximum phlo charge (`phloLimit * phloPrice`) within `2^256 - 1`, non-blank
    shard id. The uint256 serializer checks the price once more and refuses a
    value that does not fit 32 bytes.
  - Integer fields are written only from safe integers (anything else throws),
    and a negative `validAfterBlockNumber` is encoded as a valid 10-byte varint.
  - A deploy may be signed without being submitted (`Client.signDeploy`), which
    returns the signature, the deployer public key, the algorithm name, and the
    signed `DeployData` — never key material. Submitting it is the caller's step
    and does not change the key-handling boundary above.
- Source of truth:
  - `src/services/Signer/index.ts`
  - `src/services/TransactionService/index.ts`
  - `src/domains/NodeApiAdapter/index.ts`, `src/domains/NodeApiAdapter/Rust/index.ts`
  - `src/domains/BinaryWriter/index.ts`
  - `src/fabrics/deployPhlo.ts`
  - `src/domains/Signer/index.ts`
  - `src/domains/SigningSession/index.ts`
  - `src/domains/AutoTimer/index.ts`
  - `src/domains/Wallet/index.ts`
  - `src/utils/validators/primitives.ts`
  - `src/utils/validators/domain.ts`

## 4. Versioning and Migration Notes

- Encrypted payloads include a required `version` field.
- Current decrypt behavior only accepts version `2` payloads.
- Future crypto changes must:
  1. Introduce a new version number.
  2. Keep deterministic migration guidance in this document.
  3. Avoid silent fallback to weaker/legacy parameters.

### 4a. Storage Schema Versioning

Distinct from the payload `version` above: that one versions a single ciphertext,
this one versions the shape of persisted storage as a whole.

- Current schema version: `1` (`CURRENT_STORAGE_VERSION`).
- Baseline version: `1` (`BASELINE_STORAGE_VERSION`), assumed for storage that
  carries no schema record yet.
- Declared migrations: none yet; `STORAGE_MIGRATIONS` is empty because existing
  installs are already on the supported version.
- Compatibility is asserted before any table other than the metadata table is
  opened. Storage newer than the running build is refused untouched.
- A crypto profile change that alters stored payloads must ship as a storage
  migration with a new schema version, so the re-encryption is backed by the
  backup and rollback machinery rather than performed opportunistically on read.
- Source of truth:
  - `src/config/index.ts`
  - `src/services/StorageBootstrap/index.ts`
  - `src/services/StorageMigrationRunner/`
  - `src/domains/StorageMetadataStorageRepository/index.ts`

## 5. KDF Cost Evaluation

- Current status: retained at `100_000` PBKDF2 iterations.
- Rationale: preserves compatibility and predictable runtime in browser targets while current security tasks are being completed.
- Follow-up policy: re-evaluate iteration cost with benchmark data before each major release and update migration notes if increased.
