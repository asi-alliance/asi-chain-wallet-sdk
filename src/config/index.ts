export const NATIVE_TOKEN_DECIMALS_AMOUNT: number = 8;
export const MAX_NATIVE_TOKEN_DECIMALS: number = 18;

export const DEFAULT_PHLO_LIMIT: number = 500000;
export const RUST_CANARY_PHLO_LIMIT: number = 765000;
export const DEFAULT_PHLO_PRICE: number = 1;

export const ASI_RESOURCE_POLICY_HEX: string =
    "0000000000000023663172336e6f64653a67656e657369732d7265736f757263652d706f6c6963793a763200000000000002db000000000000001966" +
    "3172336e6f64653a70686c6f2d7363686564756c653a7631000000000000000800000000000000060000000000000004746573740000000000000004" +
    "726f6f740000000000000003415349000000000000000a61746f6d69632d415349000000000000000108000000000000021c00000000000000040000" +
    "0004000000000000007b0000000000000007636f6d707574650000000000000004434f4d4d00000000000000204fe858a6554cf65acca907e41bbce0" +
    "c6c1560ab65b78e1e52646a57d926fb3830000000000000020352ed97b8fa1be92c134dbcbeb944bd03b57c5fe5b7eba3aae55941507182e94000000" +
    "000000000800000000000000010000000000000080000000000000000c696e74726f64756374696f6e00000000000000046279746500000000000000" +
    "20bf524c59897ab7aa869ccf79c8a6f990959156084239619aa370d184e47e4a2f0000000000000020352ed97b8fa1be92c134dbcbeb944bd03b57c5" +
    "fe5b7eba3aae55941507182e9400000000000000080000000000000001000000000000007c00000000000000087472616e7366657200000000000000" +
    "04627974650000000000000020c8384c199e6cde2c0cac6afa3f1a9bf8be50820bcb84686f107201c4cab60cd80000000000000020352ed97b8fa1be" +
    "92c134dbcbeb944bd03b57c5fe5b7eba3aae55941507182e940000000000000008000000000000000100000000000000790000000000000005747261" +
    "63650000000000000004627974650000000000000020908704256016b2861488c10ebb616755898ae031ac1ba4dad81ec91fd05d355d000000000000" +
    "0020352ed97b8fa1be92c134dbcbeb944bd03b57c5fe5b7eba3aae55941507182e940000000000000008000000000000000100000000000000080000" +
    "0000000000000000000000000008000000000000000100000000000000202595df679351956d36278953647cb3c4364ea869ae33975df38072233940" +
    "2d88000000000000000101";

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
