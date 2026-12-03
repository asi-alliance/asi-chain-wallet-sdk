export const PRIVATE_KEY_LENGTH = 32; // bytes

export const ASI_CHAIN_PREFIX = { coinId: "000000", version: "00" };

export const ASI_COIN_TYPE = 60;

export const ASI_DECIMALS = 8;

// export const GasFee = {
//     BASE_FEE: 0.0025,
//     VARIATION_RANGE: 0.1,
//     LABEL: "ASI",
//     TRANSFER: "0.0025",
//     DEPLOY: "0.0025",
// };

export const HEX_RADIX: number = 16;

export const HEX_BYTE_PADDING: number = 64;

export const POWER_BASE: number = 10;

export const ASI_BASE_UNIT = BigInt(POWER_BASE) ** BigInt(ASI_DECIMALS);

export const MAX_INT64: bigint = (1n << 63n) - 1n;
export const MAX_UINT256: bigint = (1n << 256n) - 1n;
export const MAX_CLASSIC_PHLO_PRICE: bigint = BigInt(Number.MAX_SAFE_INTEGER);

export const SCALA_FAULT_TOLERANCE_THRESHOLD: number = 0.99;
// TODO(next-major): Remove; the rust node reports finalization through
// finalizationState instead of faultTolerance.
/** @deprecated The rust node API profile reads deploy finalization from finalizationState. */
export const RUST_FAULT_TOLERANCE_THRESHOLD: number = 0.33;

export const INVALID_BLOCK_NUMBER = -1;

export const HTTP_CLIENT_ERROR_MIN_STATUS: number = 400;
export const HTTP_CLIENT_ERROR_MAX_STATUS: number = 499;
export const HTTP_CONFLICT_STATUS: number = 409;
export const HTTP_NOT_FOUND_STATUS: number = 404;
export const HTTP_SERVICE_UNAVAILABLE_STATUS: number = 503;

export const MILLISECONDS_IN_SECOND: number = 1000;
export const MAX_TIMER_DELAY_MS: number = 2_147_483_647;

export const DIGITS_ONLY_REGEX: RegExp = /^\d+$/;
export const CANONICAL_INTEGER_REGEX: RegExp = /^(0|[1-9]\d*)$/;
export const INTEGER_REGEX: RegExp = /^-?\d+$/;
export const DECIMAL_REGEX: RegExp = /^-?\d+(?:\.\d+)?$/;
export const NON_NEGATIVE_INTEGER_REGEX = /^\d+$/;
export const NON_NEGATIVE_DECIMAL_REGEX = /^\d+(\.\d+)?$/;

export const DEFAULT_BIP_44_PATH_OPTIONS = {
    coinType: ASI_COIN_TYPE,
    account: 0,
    change: 0,
    index: 0,
};

export const ACCOUNT_KEY_PREFIX: string = "ACCOUNT";
