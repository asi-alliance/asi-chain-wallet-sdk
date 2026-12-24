export const NATIVE_TOKEN_DECIMALS_AMOUNT: number = 8;
export const MAX_NATIVE_TOKEN_DECIMALS: number = 18;

export const DEFAULT_PHLO_LIMIT: number = 500000;
export const DEFAULT_POS_PHLO_LIMIT: number = 10_000_000;
export const DEFAULT_PHLO_PRICE: number = 1;

export const DEFAULT_NODE_STORAGE_DIR: string = "./storage";

export enum KeyfileTypes {
    WALLET = "asi-wallet-keyfile",
    ACCOUNT = "asi-account-keyfile",
}
export const CURRENT_STORAGE_VERSION: number = 1;
export const BASELINE_STORAGE_VERSION: number = 1;

export const PERSISTED_STORAGE_DUMP_TYPE: string = "asi-wallet-storage-dump";
export const PERSISTED_STORAGE_DUMP_VERSION: number = 1;
export const PERSISTED_STORAGE_LOCK_NAME: string = "asi-wallet-persisted-storage";

export const ASI_WALLET_KEYFILE_VERSION: number = 1;
export const MAX_KEYFILE_ACCOUNTS: number = 1000;
export const MAX_KEYFILE_ACCOUNT_NAME_LENGTH: number = 128;

export const ExportFormat = {
    JSON: "json",
    CSV: "csv",
} as const;

export type ExportFormat = (typeof ExportFormat)[keyof typeof ExportFormat];

export const TRANSACTIONS_CSV_HEADERS: string[] = [
    "Date",
    "Time",
    "Type",
    "Status",
    "From",
    "To",
    "Amount",
    "Gas Cost",
    "Deploy ID",
    "Block Hash",
    "Network ID",
];

export const GasFee = {
    MIN: 170000n,
    MAX: 250000n,
};

export const DEPLOY_STATUS_POLLING_TIMEOUT: number = 3 * 60 * 1000;
export const RESERVATION_EXPIRATION_TIME: number = 5 * 60 * 1000;
// A Rust node can hold an accepted deploy in its queue for longer than the
// fixed watch timeout and reservation TTL. The queue drained for up to 27
// minutes in the node's load tests, so a Rust reservation keeps its funds
// until this deadline. Terminal verdicts and confirmation still release it
// earlier, and the node's own validity window can close it sooner.
export const DEPLOY_PENDING_EXPIRATION_TIME: number = 45 * 60 * 1000;
export const DEFAULT_REQUEST_TIMEOUT: number = 30 * 1000;
export const DEPLOY_VERDICT_REQUEST_TIMEOUT: number = 2 * 1000;

export const RequirePassword = {
    ONCE_PER_SESSION: "once-per-session",
    EVERY_SIGNATURE: "every-signature",
} as const;

export type RequirePassword =
    (typeof RequirePassword)[keyof typeof RequirePassword];

export const DEFAULT_AUTO_LOCK_MS: number = 15 * 60 * 1000;

export const DEFAULT_DRAIN_TIMEOUT_MS: number = 10 * 1000;
export const SUBMISSION_SETTLE_TIMEOUT_MS: number =
    DEFAULT_REQUEST_TIMEOUT + DEFAULT_DRAIN_TIMEOUT_MS;
