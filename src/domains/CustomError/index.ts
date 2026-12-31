import { NetworkId } from "@domains/Network";
import type { Address } from "@domains/Wallet";
import {
    DeployAdmissionCode,
    DeployQueueCause,
    DeployQueueRefusalCode,
    DeployRejectionCode,
    DeployStatus,
    DeployVerdictStatus,
} from "@domains/Deploy";

export enum CustomErrorCode {
    WALLET_LOCKED = "WALLET_LOCKED",
    NETWORK_BUSY = "NETWORK_BUSY",
    STORAGE_BUSY = "STORAGE_BUSY",
    STORAGE_VERSION_DOWNGRADE = "STORAGE_VERSION_DOWNGRADE",
    STORAGE_MIGRATION_FAILED = "STORAGE_MIGRATION_FAILED",
    STORAGE_MIGRATION_INTERRUPTED = "STORAGE_MIGRATION_INTERRUPTED",
    STORAGE_MIGRATION_ROLLBACK_FAILED = "STORAGE_MIGRATION_ROLLBACK_FAILED",
    STORAGE_MIGRATION_CHAIN_INVALID = "STORAGE_MIGRATION_CHAIN_INVALID",
    PERSISTED_STORAGE_EXPORT_FAILED = "PERSISTED_STORAGE_EXPORT_FAILED",
    PERSISTED_STORAGE_IMPORT_REJECTED = "PERSISTED_STORAGE_IMPORT_REJECTED",
    PERSISTED_STORAGE_IMPORT_FAILED = "PERSISTED_STORAGE_IMPORT_FAILED",
    PERSISTED_STORAGE_IMPORT_INTERRUPTED = "PERSISTED_STORAGE_IMPORT_INTERRUPTED",
    BALANCE_UNAVAILABLE = "BALANCE_UNAVAILABLE",
    DUPLICATE_WALLET = "DUPLICATE_WALLET",
    DUPLICATE_ACCOUNT = "DUPLICATE_ACCOUNT",
    WALLET_ACTION_IN_PROGRESS = "WALLET_ACTION_IN_PROGRESS",
    RESERVATION_ACTION_IN_PROGRESS = "RESERVATION_ACTION_IN_PROGRESS",
    INVALID_KEYFILE = "INVALID_KEYFILE",
    INVALID_KEYFILE_PASSWORD = "INVALID_KEYFILE_PASSWORD",
    KEYFILE_WALLET_NOT_FOUND = "KEYFILE_WALLET_NOT_FOUND",
    WALLET_OPERATION_CANCELLED = "WALLET_OPERATION_CANCELLED",
    DOMAIN_CLOSED = "DOMAIN_CLOSED",
    OPERATIONS_SUSPENDED = "OPERATIONS_SUSPENDED",
    INVALID_PASSWORD = "INVALID_PASSWORD",
    CORRUPTED_DATA = "CORRUPTED_DATA",
    UNSUPPORTED_ENCRYPTION_VERSION = "UNSUPPORTED_ENCRYPTION_VERSION",
    KEY_DERIVATION_FAILED = "KEY_DERIVATION_FAILED",
    STORAGE_OPERATION_FAILED = "STORAGE_OPERATION_FAILED",
    API_REQUEST_FAILED = "API_REQUEST_FAILED",
    DEPLOY_SUBMISSION_REJECTED = "DEPLOY_SUBMISSION_REJECTED",
    DEPLOY_ADMISSION_REFUSED = "DEPLOY_ADMISSION_REFUSED",
    DEPLOY_TOO_LARGE = "DEPLOY_TOO_LARGE",
    DEPLOY_EXPIRED = "DEPLOY_EXPIRED",
    DEPLOY_WINDOW_INVALID = "DEPLOY_WINDOW_INVALID",
    VALIDATOR_NOT_BONDED = "VALIDATOR_NOT_BONDED",
    DEPLOY_QUEUE_FULL = "DEPLOY_QUEUE_FULL",
    DEPLOY_VERDICT_REJECTED = "DEPLOY_VERDICT_REJECTED",
    DEPLOY_VERDICT_EXPIRED = "DEPLOY_VERDICT_EXPIRED",
    DEPLOY_VERDICT_FAILED = "DEPLOY_VERDICT_FAILED",
    DEPLOY_QUEUE_UNAVAILABLE = "DEPLOY_QUEUE_UNAVAILABLE",
    DEPLOY_TIMEOUT = "DEPLOY_TIMEOUT",
    UNSUPPORTED_VALIDATOR_OPERATION = "UNSUPPORTED_VALIDATOR_OPERATION",
    DEPLOY_EXECUTION_FAILED = "DEPLOY_EXECUTION_FAILED",
    POS_RESULT_UNAVAILABLE = "POS_RESULT_UNAVAILABLE",
    HD_WALLET_ONLY_OPERATION = "HD_WALLET_ONLY_OPERATION",
    LAST_ACCOUNT_REMOVAL = "LAST_ACCOUNT_REMOVAL",
    UNKNOWN_ACCOUNT = "UNKNOWN_ACCOUNT",
    ACCOUNT_BUSY = "ACCOUNT_BUSY",
    ACCOUNT_HIDE_REJECTED = "ACCOUNT_HIDE_REJECTED",
    HIDDEN_ACCOUNT_UPDATE = "HIDDEN_ACCOUNT_UPDATE",
}

export enum WalletAction {
    OPEN = "OPEN",
    // TODO(next-major): Remove DERIVE_ACCOUNT, use SAVE_ACCOUNTS for derivation and simplify the guard key.
    /** @deprecated Use {@link WalletAction.SAVE_ACCOUNTS} instead. */
    DERIVE_ACCOUNT = "DERIVE_ACCOUNT",
    SAVE_ACCOUNTS = "SAVE_ACCOUNTS",
    SUBMIT_DEPLOY = "SUBMIT_DEPLOY",
    EXPORT_KEYFILE = "EXPORT_KEYFILE",
    UPDATE_WALLET = "UPDATE_WALLET",
}

export enum ReservationAction {
    ADD = "ADD",
    UPDATE = "UPDATE",
    REMOVE = "REMOVE",
    TRANSFER = "TRANSFER",
    DEPLOY = "DEPLOY",
    NETWORK_CLEANUP = "NETWORK_CLEANUP",
}

export enum StorageMigrationChainViolation {
    DUPLICATE_VERSION = "DUPLICATE_VERSION",
    VERSION_OUT_OF_RANGE = "VERSION_OUT_OF_RANGE",
    MISSING_MIGRATION = "MISSING_MIGRATION",
}

export enum StorageMigrationInterruptionReason {
    ROLLBACK_FAILED = "ROLLBACK_FAILED",
    MIGRATION_NOT_RESUMABLE = "MIGRATION_NOT_RESUMABLE",
    MIGRATION_NOT_FOUND = "MIGRATION_NOT_FOUND",
}

export enum AccountHideRejectionReason {
    LAST_VISIBLE_ACCOUNT = "LAST_VISIBLE_ACCOUNT",
    ROOT_ACCOUNT = "ROOT_ACCOUNT",
}

export enum PersistedStorageImportRejection {
    INVALID_FORMAT = "INVALID_FORMAT",
    UNKNOWN_ENVELOPE = "UNKNOWN_ENVELOPE",
    INVALID_PASSWORD = "INVALID_PASSWORD",
    NEWER_SCHEMA = "NEWER_SCHEMA",
    INTERRUPTED_MIGRATION = "INTERRUPTED_MIGRATION",
    UNKNOWN_TABLE = "UNKNOWN_TABLE",
    STORAGE_NOT_EMPTY = "STORAGE_NOT_EMPTY",
}

export enum UnknownErrorReason {
    STORAGE = "browser storage did not report a reason",
    STORAGE_MIGRATION = "the storage migration did not report a reason",
    NODE_API = "node api did not report a reason",
    GRAPHQL_API = "graphql api did not report a reason",
    CRYPTO = "the crypto engine did not report a reason",
}

export enum CorruptedDataSource {
    ENCRYPTED_SALT = "the salt of the encrypted payload",
    ENCRYPTED_IV = "the initialization vector of the encrypted payload",
    ENCRYPTED_CONTENT = "the content of the encrypted payload",
    WALLET_SECRET = "the decrypted wallet secret",
    RESERVATION_DATA = "the decrypted transaction reservation",
}

export enum StorageOperation {
    OPEN_DATABASE = "open the database",
    CLEAR_DATABASE = "clear the database",
    CREATE_TABLE = "create the table",
    DROP_TABLE = "drop the table",
    RUN_TRANSACTION = "run a transaction on the table",
    FINISH_TRANSACTION = "finish an aborted transaction on the table",
}

export enum ApiSource {
    NODE = "node api",
    GRAPHQL = "graphql api",
}

export interface IErrorContext {
    context: string;
}

export class CustomError extends Error {
    public readonly code: CustomErrorCode;
    public readonly status: number;

    constructor(code: CustomErrorCode, message: string, status: number) {
        super(message);

        this.name = new.target.name;
        this.code = code;
        this.status = status;
    }
}

export class WalletLockedError extends CustomError {
    constructor(
        message: string = "Wallet signing session is locked or expired, re-authentication is required",
    ) {
        super(CustomErrorCode.WALLET_LOCKED, message, 403);
    }
}

export class WalletOperationCancelledError extends CustomError {
    public readonly signerId: string;

    constructor(
        signerId: string,
        message: string = `Wallet ${signerId} operation was cancelled because the wallet was locked or closed while the operation was in progress`,
    ) {
        super(CustomErrorCode.WALLET_OPERATION_CANCELLED, message, 409);

        this.signerId = signerId;
    }
}

export class InvalidPasswordError extends CustomError {
    public readonly details: string | null;

    constructor(details: string | null = null) {
        super(
            CustomErrorCode.INVALID_PASSWORD,
            details ? `Password not valid: ${details}` : "Password not valid",
            403,
        );

        this.details = details;
    }
}

export class CorruptedDataError extends CustomError {
    public readonly source: CorruptedDataSource;

    constructor(
        source: CorruptedDataSource,
        message: string = `Cannot read ${source}, the data is corrupted`,
    ) {
        super(CustomErrorCode.CORRUPTED_DATA, message, 422);

        this.source = source;
    }
}

export class UnsupportedEncryptionVersionError extends CustomError {
    public readonly version: number;
    public readonly supportedVersion: number;

    constructor(
        version: number,
        supportedVersion: number,
        message: string = `Unsupported version ${version} of the encrypted payload, this SDK build supports version ${supportedVersion}`,
    ) {
        super(CustomErrorCode.UNSUPPORTED_ENCRYPTION_VERSION, message, 400);

        this.version = version;
        this.supportedVersion = supportedVersion;
    }
}

export class KeyDerivationError extends CustomError {
    public readonly reason: string;

    constructor(reason: string) {
        super(
            CustomErrorCode.KEY_DERIVATION_FAILED,
            `Encryption key could not be derived from the password: ${reason}`,
            500,
        );

        this.reason = reason;
    }
}

export class StorageOperationError extends CustomError {
    public readonly operation: StorageOperation;
    public readonly target: string;
    public readonly reason: string;

    constructor(operation: StorageOperation, target: string, reason: string) {
        super(
            CustomErrorCode.STORAGE_OPERATION_FAILED,
            `Storage failed to ${operation} '${target}': ${reason}`,
            500,
        );

        this.operation = operation;
        this.target = target;
        this.reason = reason;
    }
}

interface RetryTiming {
    retryAtMs?: number;
    resumeAtMs?: number;
}

export class ApiRequestError extends CustomError {
    public readonly retryAtMs?: number;
    public readonly resumeAtMs?: number;
    public readonly source: ApiSource;
    public readonly operation: string;
    public readonly reason: string;

    constructor(
        source: ApiSource,
        operation: string,
        reason: string,
        code: CustomErrorCode = CustomErrorCode.API_REQUEST_FAILED,
        status: number = 502,
        timing?: RetryTiming,
    ) {
        super(
            code,
            `Request to the ${source} failed during ${operation}: ${reason}`,
            status,
        );

        this.retryAtMs = timing?.retryAtMs;
        this.resumeAtMs = timing?.resumeAtMs;
        this.source = source;
        this.operation = operation;
        this.reason = reason;
    }
}

export class DeploySubmissionRejectedError extends ApiRequestError {
    constructor(
        operation: string,
        reason: string,
        code: CustomErrorCode = CustomErrorCode.DEPLOY_SUBMISSION_REJECTED,
        status: number = 400,
    ) {
        super(ApiSource.NODE, operation, reason, code, status);
    }
}

export class DeployRefusalError extends DeploySubmissionRejectedError {
    public readonly deployId: string;
    public readonly retryable: boolean;
    public readonly retryAfterMs: number | undefined;

    constructor(
        operation: string,
        reason: string,
        code: CustomErrorCode,
        status: number,
        deployId: string,
        retryable: boolean,
        retryAfterMs?: number,
    ) {
        super(operation, reason, code, status);

        this.deployId = deployId;
        this.retryable = retryable;
        this.retryAfterMs = retryAfterMs;
    }
}

export class DeployAdmissionRefusedError extends DeployRefusalError {
    public readonly admissionCode: DeployAdmissionCode;

    constructor(
        operation: string,
        reason: string,
        admissionCode: DeployAdmissionCode,
        deployId: string,
    ) {
        super(
            operation,
            reason,
            CustomErrorCode.DEPLOY_ADMISSION_REFUSED,
            503,
            deployId,
            true,
        );

        this.admissionCode = admissionCode;
    }
}

const DEPLOY_REJECTION_ERROR_CODES: Readonly<Record<DeployRejectionCode, CustomErrorCode>> = {
    deploy_too_large: CustomErrorCode.DEPLOY_TOO_LARGE,
    deploy_expired: CustomErrorCode.DEPLOY_EXPIRED,
    invalid_deploy_window: CustomErrorCode.DEPLOY_WINDOW_INVALID,
    validator_not_bonded: CustomErrorCode.VALIDATOR_NOT_BONDED,
};

export class DeployRefusedError extends DeployRefusalError {
    public readonly rejectionCode: DeployRejectionCode;

    constructor(
        operation: string,
        reason: string,
        rejectionCode: DeployRejectionCode,
        deployId: string,
        status: number,
    ) {
        super(
            operation,
            reason,
            DEPLOY_REJECTION_ERROR_CODES[rejectionCode],
            status,
            deployId,
            rejectionCode === "invalid_deploy_window",
        );

        this.rejectionCode = rejectionCode;
    }
}

export class DeployQueueRefusedError extends DeployRefusalError {
    public readonly queueCode: DeployQueueRefusalCode;
    public readonly queueCause?: DeployQueueCause;

    constructor(
        operation: string,
        reason: string,
        queueCode: DeployQueueRefusalCode,
        deployId: string,
        retryAfterMs: number | undefined,
        queueCause?: DeployQueueCause,
    ) {
        super(
            operation,
            reason,
            queueCode === "deploy_queue_full"
                ? CustomErrorCode.DEPLOY_QUEUE_FULL
                : CustomErrorCode.DEPLOY_QUEUE_UNAVAILABLE,
            503,
            deployId,
            queueCode !== "deploy_queue_full" ||
                queueCause === "deployer_share",
            retryAfterMs,
        );

        this.queueCode = queueCode;
        this.queueCause =
            queueCode === "deploy_queue_full" ? queueCause : undefined;
    }
}

const DEPLOY_VERDICT_ERROR_CODES: Readonly<
    Record<DeployVerdictStatus, CustomErrorCode>
> = {
    [DeployStatus.REJECTED]: CustomErrorCode.DEPLOY_VERDICT_REJECTED,
    [DeployStatus.EXPIRED]: CustomErrorCode.DEPLOY_VERDICT_EXPIRED,
    [DeployStatus.FAILED]: CustomErrorCode.DEPLOY_VERDICT_FAILED,
};

const DEPLOY_VERDICT_MESSAGES: Readonly<Record<DeployVerdictStatus, string>> = {
    [DeployStatus.REJECTED]:
        "was rejected by the node when its deploy queue released it, and never executed",
    [DeployStatus.EXPIRED]:
        "expired without its effects reaching finalized state",
    [DeployStatus.FAILED]: "executed and failed, so its effects did not apply",
};

export class DeployVerdictError extends CustomError {
    public readonly deployId: string;
    public readonly state: DeployVerdictStatus;
    public readonly detail: string | undefined;

    constructor(deployId: string, state: DeployVerdictStatus, detail?: string) {
        super(
            DEPLOY_VERDICT_ERROR_CODES[state],
            `Deploy ${deployId} ${DEPLOY_VERDICT_MESSAGES[state]}${detail ? `: ${detail}` : ""}`,
            422,
        );

        this.deployId = deployId;
        this.state = state;
        this.detail = detail;
    }
}

export class UnsupportedValidatorOperationError extends CustomError {
    constructor() {
        super(
            CustomErrorCode.UNSUPPORTED_VALIDATOR_OPERATION,
            "Validator bonding and withdrawal require the Rust node API profile",
            400,
        );
    }
}

export class DeployExecutionError extends CustomError {
    constructor(public readonly deployId: string) {
        super(
            CustomErrorCode.DEPLOY_EXECUTION_FAILED,
            `Deploy ${deployId} finalized with an execution error`,
            422,
        );
    }
}

export class PosResultUnavailableError extends ApiRequestError {
    constructor(public readonly deployId: string, timing?: RetryTiming) {
        super(
            ApiSource.NODE,
            "getPosResult",
            `Could not read a valid PoS result for deploy ${deployId}`,
            CustomErrorCode.POS_RESULT_UNAVAILABLE,
            timing ? 429 : 502,
            timing,
        );
    }
}

export class DeploySubmissionUnknownError extends ApiRequestError {
    public readonly deployId: string;

    constructor(operation: string, reason: string, deployId: string) {
        // TODO(next-major): Report a dedicated DEPLOY_SUBMISSION_UNKNOWN code
        // and say in the reason that the outcome is unknown; it keeps the
        // API_REQUEST_FAILED code and the reason that a failed submission
        // had before.
        super(ApiSource.NODE, operation, reason);

        this.deployId = deployId;
    }
}

export class DeployTimeoutError extends CustomError {
    public readonly deployId: string;
    public readonly timeoutMs: number;

    constructor(
        deployId: string,
        timeoutMs: number,
        message: string = `Deploy ${deployId} was not finalized within ${timeoutMs} ms, it may still be processed by the network`,
    ) {
        super(CustomErrorCode.DEPLOY_TIMEOUT, message, 408);

        this.deployId = deployId;
        this.timeoutMs = timeoutMs;
    }
}

export class DomainClosedError extends CustomError {
    public readonly domainName: string;

    constructor(
        domainName: string,
        message: string = `${domainName} is closed and cannot be used, create a new instance instead`,
    ) {
        super(CustomErrorCode.DOMAIN_CLOSED, message, 410);

        this.domainName = domainName;
    }
}

export class OperationsSuspendedError extends CustomError {
    constructor(
        message: string = "New operations are rejected until the running exclusive lifecycle action finishes",
    ) {
        super(CustomErrorCode.OPERATIONS_SUSPENDED, message, 409);
    }
}

export class DuplicateWalletError extends CustomError {
    public readonly existingSignerId: string;

    constructor(
        existingSignerId: string,
        message: string = `This secret is already imported as the wallet ${existingSignerId}`,
    ) {
        super(CustomErrorCode.DUPLICATE_WALLET, message, 409);

        this.existingSignerId = existingSignerId;
    }
}

export class DuplicateAccountError extends CustomError {
    public readonly existingSignerId: string;
    public readonly existingAccountId: string;

    constructor(
        existingSignerId: string,
        existingAccountId: string,
        message: string = `This key already belongs to the account ${existingAccountId} of the wallet ${existingSignerId}`,
    ) {
        super(CustomErrorCode.DUPLICATE_ACCOUNT, message, 409);

        this.existingSignerId = existingSignerId;
        this.existingAccountId = existingAccountId;
    }
}

export class WalletActionInProgressError extends CustomError {
    public readonly action: WalletAction;
    public readonly signerId: string;

    constructor(
        action: WalletAction,
        signerId: string,
        message: string = `Wallet ${signerId} already has the ${action} action in progress`,
    ) {
        super(CustomErrorCode.WALLET_ACTION_IN_PROGRESS, message, 409);

        this.action = action;
        this.signerId = signerId;
    }
}

export class ReservationActionInProgressError extends CustomError {
    public readonly action: ReservationAction;
    public readonly networkId: NetworkId;
    public readonly accountId?: string;

    constructor(
        action: ReservationAction,
        networkId: NetworkId,
        accountId?: string,
        message: string = accountId
            ? `Account ${accountId} already has the ${action} reservation action in progress on the network ${networkId}`
            : `The ${action} reservation action is already in progress on the network ${networkId}`,
    ) {
        super(CustomErrorCode.RESERVATION_ACTION_IN_PROGRESS, message, 409);

        this.action = action;
        this.networkId = networkId;
        this.accountId = accountId;
    }
}

export class HDWalletOnlyOperationError extends CustomError {
    public readonly operation: string;

    constructor(
        operation: string,
        message: string = `Operation ${operation} is available only for HD wallets`,
    ) {
        super(CustomErrorCode.HD_WALLET_ONLY_OPERATION, message, 403);

        this.operation = operation;
    }
}

export class LastAccountRemovalError extends CustomError {
    public readonly walletId: string;
    public readonly accountId: string;

    constructor(
        walletId: string,
        accountId: string,
        message: string = `Account ${accountId} is the last account of the wallet ${walletId} and cannot be removed`,
    ) {
        super(CustomErrorCode.LAST_ACCOUNT_REMOVAL, message, 409);

        this.walletId = walletId;
        this.accountId = accountId;
    }
}

export class AccountBusyError extends CustomError {
    public readonly walletId: string;
    public readonly accountId: string;

    constructor(
        walletId: string,
        accountId: string,
        message: string = `Account ${accountId} of the wallet ${walletId} has an operation in progress and cannot be removed`,
    ) {
        super(CustomErrorCode.ACCOUNT_BUSY, message, 409);

        this.walletId = walletId;
        this.accountId = accountId;
    }
}

export class AccountHideRejectedError extends CustomError {
    public readonly walletId: string;
    public readonly accountId: string;
    public readonly reason: AccountHideRejectionReason;

    constructor(
        walletId: string,
        accountId: string,
        reason: AccountHideRejectionReason,
        message: string = `Account ${accountId} of the wallet ${walletId} cannot be hidden (${reason})`,
    ) {
        super(CustomErrorCode.ACCOUNT_HIDE_REJECTED, message, 409);

        this.walletId = walletId;
        this.accountId = accountId;
        this.reason = reason;
    }
}

export class HiddenAccountUpdateError extends CustomError {
    constructor(public readonly accountId: string) {
        super(
            CustomErrorCode.HIDDEN_ACCOUNT_UPDATE,
            `Hidden account ${accountId} cannot be updated`,
            409,
        );
    }
}

export class UnknownAccountError extends CustomError {
    public readonly walletId: string;
    public readonly accountId: string;

    constructor(
        walletId: string,
        accountId: string,
        message: string = `Account ${accountId} does not belong to the wallet ${walletId}`,
    ) {
        super(CustomErrorCode.UNKNOWN_ACCOUNT, message, 404);

        this.walletId = walletId;
        this.accountId = accountId;
    }
}

export class InvalidKeyfileError extends CustomError {
    constructor(
        message: string = "Keyfile is malformed or has an unsupported version",
    ) {
        super(CustomErrorCode.INVALID_KEYFILE, message, 400);
    }
}

export class InvalidKeyfilePasswordError extends CustomError {
    constructor(
        message: string = "Keyfile cannot be decrypted with the provided password",
    ) {
        super(CustomErrorCode.INVALID_KEYFILE_PASSWORD, message, 401);
    }
}

export class KeyfileWalletNotFoundError extends CustomError {
    constructor(
        message: string = "No stored wallet matches the keyfile secret and root HD path, its accounts have no wallet to be imported into",
    ) {
        super(CustomErrorCode.KEYFILE_WALLET_NOT_FOUND, message, 404);
    }
}

export class NetworkBusyError extends CustomError {
    public readonly networkId: NetworkId;

    constructor(
        networkId: NetworkId,
        message: string = `Network ${networkId} has an operation in progress and cannot be switched, updated or removed`,
    ) {
        super(CustomErrorCode.NETWORK_BUSY, message, 409);

        this.networkId = networkId;
    }
}

export class StorageBusyError extends CustomError {
    constructor(
        message: string = "Persisted storage is busy: a storage export, import or clear cannot run together with storage writes. Try again when the running operation finishes",
    ) {
        super(CustomErrorCode.STORAGE_BUSY, message, 409);
    }
}

export class StorageSchemaError extends CustomError {
    public readonly isStorageIntact: boolean;

    constructor(
        code: CustomErrorCode,
        message: string,
        status: number,
        isStorageIntact: boolean,
    ) {
        super(code, message, status);

        this.isStorageIntact = isStorageIntact;
    }
}

export class StorageVersionDowngradeError extends StorageSchemaError {
    public readonly storedVersion: number;
    public readonly supportedVersion: number;

    constructor(
        storedVersion: number,
        supportedVersion: number,
        message: string = `Persisted storage uses schema version ${storedVersion}, while this SDK build supports version ${supportedVersion}. Storage was left untouched, update the SDK to read this data`,
    ) {
        super(CustomErrorCode.STORAGE_VERSION_DOWNGRADE, message, 409, true);

        this.storedVersion = storedVersion;
        this.supportedVersion = supportedVersion;
    }
}

export class StorageMigrationChainError extends CustomError {
    public readonly violation: StorageMigrationChainViolation;
    public readonly versions: number[];

    constructor(
        violation: StorageMigrationChainViolation,
        versions: number[],
        message: string = `Storage migration chain is invalid (${violation}) for schema versions ${versions.join(", ")}`,
    ) {
        super(CustomErrorCode.STORAGE_MIGRATION_CHAIN_INVALID, message, 500);

        this.violation = violation;
        this.versions = versions;
    }
}

export class StorageMigrationFailedError extends StorageSchemaError {
    public readonly failedVersion: number;
    public readonly description: string;
    public readonly storedVersion: number;
    public readonly migrationError: unknown;

    constructor(
        failedVersion: number,
        description: string,
        storedVersion: number,
        migrationError: unknown,
        message: string = `Migration to storage schema version ${failedVersion} (${description}) failed and was rolled back. Storage is intact on schema version ${storedVersion} and can be read by the previous SDK build`,
    ) {
        super(CustomErrorCode.STORAGE_MIGRATION_FAILED, message, 500, true);

        this.failedVersion = failedVersion;
        this.description = description;
        this.storedVersion = storedVersion;
        this.migrationError = migrationError;
    }
}

export class StorageMigrationInterruptedError extends StorageSchemaError {
    public readonly pendingVersion: number;
    public readonly reason: StorageMigrationInterruptionReason;

    constructor(
        pendingVersion: number,
        reason: StorageMigrationInterruptionReason,
        message: string = `Migration to storage schema version ${pendingVersion} did not finish (${reason}). Storage state is unknown and cannot be migrated automatically`,
    ) {
        super(
            CustomErrorCode.STORAGE_MIGRATION_INTERRUPTED,
            message,
            409,
            false,
        );

        this.pendingVersion = pendingVersion;
        this.reason = reason;
    }
}

export class StorageMigrationRollbackError extends StorageSchemaError {
    public readonly failedVersion: number;
    public readonly failures: string[];
    public readonly migrationError: unknown;

    constructor(
        failedVersion: number,
        failures: string[],
        migrationError: unknown,
        message: string = `Migration to storage schema version ${failedVersion} failed and its rollback did not complete (${failures.join("; ")}). Storage holds partially migrated data and must be restored from an export or re-imported`,
    ) {
        super(
            CustomErrorCode.STORAGE_MIGRATION_ROLLBACK_FAILED,
            message,
            500,
            false,
        );

        this.failedVersion = failedVersion;
        this.failures = failures;
        this.migrationError = migrationError;
    }
}

export class PersistedStorageExportError extends StorageSchemaError {
    public readonly reason: string;
    public readonly exportError: unknown;

    constructor(
        reason: string,
        exportError: unknown,
        message: string = `Persisted storage could not be exported: ${reason}. Storage was only read and is left untouched`,
    ) {
        super(
            CustomErrorCode.PERSISTED_STORAGE_EXPORT_FAILED,
            message,
            500,
            true,
        );

        this.reason = reason;
        this.exportError = exportError;
    }
}

export class PersistedStorageImportRejectedError extends StorageSchemaError {
    public readonly rejection: PersistedStorageImportRejection;
    public readonly reason: string;

    constructor(
        rejection: PersistedStorageImportRejection,
        reason: string,
        message: string = `Persisted storage dump was rejected (${rejection}): ${reason}. Storage was left untouched`,
    ) {
        super(
            CustomErrorCode.PERSISTED_STORAGE_IMPORT_REJECTED,
            message,
            422,
            true,
        );

        this.rejection = rejection;
        this.reason = reason;
    }
}

export class PersistedStorageImportError extends StorageSchemaError {
    public readonly reason: string;
    public readonly importError: unknown;
    public readonly rollbackFailures: string[];

    constructor(
        reason: string,
        importError: unknown,
        rollbackFailures: string[],
        message: string = rollbackFailures.length
            ? `Persisted storage dump could not be imported (${reason}) and its rollback did not complete (${rollbackFailures.join("; ")}). Storage holds part of the dump`
            : `Persisted storage dump could not be imported: ${reason}. Storage holds none of the dump records`,
    ) {
        super(
            CustomErrorCode.PERSISTED_STORAGE_IMPORT_FAILED,
            message,
            500,
            !rollbackFailures.length,
        );

        this.reason = reason;
        this.importError = importError;
        this.rollbackFailures = rollbackFailures;
    }
}

export class PersistedStorageImportInterruptedError extends StorageSchemaError {
    constructor(
        message: string = "A persisted storage import did not finish, so the storage holds part of a dump. Import the dump again or clear the storage",
    ) {
        super(
            CustomErrorCode.PERSISTED_STORAGE_IMPORT_INTERRUPTED,
            message,
            409,
            false,
        );
    }
}

export class BalanceUnavailableError extends CustomError {
    public readonly retryAtMs?: number;
    public readonly resumeAtMs?: number;
    public readonly address: Address;
    public readonly reason: string;

    constructor(address: Address, reason: string, timing?: RetryTiming) {
        super(
            CustomErrorCode.BALANCE_UNAVAILABLE,
            `Balance of ${address} could not be read: ${reason}`,
            502,
        );

        this.address = address;
        this.reason = reason;
        this.retryAtMs = timing?.retryAtMs;
        this.resumeAtMs = timing?.resumeAtMs;
    }
}
