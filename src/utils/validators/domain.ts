import type { Address } from "@domains/Wallet";
import type { IErrorContext } from "@domains/CustomError";
import type { ITransactionReservationInput } from "@domains/Transaction";
import type { TCreateTransactionReservationPayload } from "@fabrics/transactionReservation";
import type { TDeployDetails } from "@services/TransactionService";
import type { IWalletKeyfile } from "@services/ExportKeyfileService";
import type { IKeyfileWalletAccount } from "@services/KeyfileSerializer";
import {
    ASI_WALLET_KEYFILE_VERSION,
    GasFee,
    KeyfileTypes,
    MAX_KEYFILE_ACCOUNT_NAME_LENGTH,
    MAX_KEYFILE_ACCOUNTS,
    MAX_NATIVE_TOKEN_DECIMALS,
} from "@config/index";
import Bip44Path from "@domains/Bip44Path";
import { NODE_API_PROFILES } from "@domains/NodeApiProfile";
import { WalletTypes } from "@domains/Signer";
import blakejs from "blakejs";
import {
    isBlockNumber,
    isEncryptedData,
    isKeyfileWalletAccount,
    isNativeTokenDecimals,
    isNodeApiProfile,
    isNonEmptyString,
    isRecord,
    isUint256,
    isValidNextDerivationIndex,
} from "@utils/guards";
import { ASI_CHAIN_PREFIX, MAX_CLASSIC_PHLO_PRICE } from "@utils/constants";
import {
    NETWORK_SERVICE_URL_FIELDS,
    NETWORK_URL_FIELDS,
    type INetworkConfig,
    type INetworkRecordInput,
    type NetworkName,
} from "@domains/Network";
import {
    decodeBase16,
    decodeBase58,
    encodeBase16,
    encodeBase58,
} from "@utils/codec";
import { isSameNetworkConfig } from "@utils/functions";
import { isIntegerInRange } from "./primitives";
import { validateUrl } from "./url";

const { blake2bHex } = blakejs;

export const validateAccountName = (
    name: string,
    maxLength: number = MAX_KEYFILE_ACCOUNT_NAME_LENGTH,
): { isValid: boolean; error?: string } => {
    if (!isNonEmptyString(name)) {
        return { isValid: false, error: "Account name is required" };
    }

    const limit: number =
        maxLength < MAX_KEYFILE_ACCOUNT_NAME_LENGTH
            ? maxLength
            : MAX_KEYFILE_ACCOUNT_NAME_LENGTH;

    if (name.length > limit) {
        return {
            isValid: false,
            error: `Account name must be ${limit} characters or less`,
        };
    }

    return { isValid: true };
};

export const validateWalletAccountCount = (
    count: number,
): { isValid: boolean; error?: string } => {
    if (!isIntegerInRange(count, 0, MAX_KEYFILE_ACCOUNTS)) {
        return {
            isValid: false,
            error: `Wallet must contain ${MAX_KEYFILE_ACCOUNTS} accounts or less`,
        };
    }

    return { isValid: true };
};

const ADDRESS_START_STRING = "1111";
const ADDRESS_MINIMUM_LENGTH = 50;
const ADDRESS_MAXIMUM_LENGTH = 54;
const ADDRESS_ALPHABET_REGEX = /^[a-zA-Z0-9]+$/;
const ADDRESS_BASE58_ALPHABET_REGEX = /^[1-9A-HJ-NP-Za-km-z]+$/;
const ADDRESS_PAYLOAD_HEX_LENGTH = 72;
const ADDRESS_CHECKSUM_HEX_LENGTH = 8;
const ADDRESS_TOTAL_HEX_LENGTH =
    ADDRESS_PAYLOAD_HEX_LENGTH + ADDRESS_CHECKSUM_HEX_LENGTH;
const ADDRESS_PREFIX_HEX = `${ASI_CHAIN_PREFIX.coinId}${ASI_CHAIN_PREFIX.version}`;

export enum AddressValidationErrorCode {
    INVALID_PREFIX = "INVALID_PREFIX",
    INVALID_LENGTH = "INVALID_LENGTH",
    INVALID_ALPHABET = "INVALID_ALPHABET",
    INVALID_BASE58 = "INVALID_BASE58",
    INVALID_HEX_LENGTH = "INVALID_HEX_LENGTH",
    INVALID_CHAIN_PREFIX = "INVALID_CHAIN_PREFIX",
    INVALID_CHECKSUM = "INVALID_CHECKSUM",
    NON_CANONICAL = "NON_CANONICAL",
}

export interface AddressValidationResult {
    isValid: boolean;
    errorCode?: AddressValidationErrorCode;
}

const getInvalidResult = (
    errorCode: AddressValidationErrorCode,
): AddressValidationResult => ({
    isValid: false,
    errorCode,
});

export const validateAddress = (address: string): AddressValidationResult => {
    if (!address.startsWith(ADDRESS_START_STRING)) {
        return getInvalidResult(AddressValidationErrorCode.INVALID_PREFIX);
    }

    if (
        address.length < ADDRESS_MINIMUM_LENGTH ||
        address.length > ADDRESS_MAXIMUM_LENGTH
    ) {
        return getInvalidResult(AddressValidationErrorCode.INVALID_LENGTH);
    }

    if (!ADDRESS_ALPHABET_REGEX.test(address)) {
        return getInvalidResult(AddressValidationErrorCode.INVALID_ALPHABET);
    }
    if (!ADDRESS_BASE58_ALPHABET_REGEX.test(address)) {
        return getInvalidResult(AddressValidationErrorCode.INVALID_BASE58);
    }
    const decodedHex = encodeBase16(decodeBase58(address));

    if (decodedHex.length !== ADDRESS_TOTAL_HEX_LENGTH) {
        return getInvalidResult(AddressValidationErrorCode.INVALID_HEX_LENGTH);
    }

    const canonicalAddress = encodeBase58(decodedHex);
    if (canonicalAddress !== address) {
        return getInvalidResult(AddressValidationErrorCode.NON_CANONICAL);
    }

    const payloadHex = decodedHex.slice(0, ADDRESS_PAYLOAD_HEX_LENGTH);
    const checksumHex = decodedHex.slice(ADDRESS_PAYLOAD_HEX_LENGTH);

    if (!payloadHex.startsWith(ADDRESS_PREFIX_HEX)) {
        return getInvalidResult(
            AddressValidationErrorCode.INVALID_CHAIN_PREFIX,
        );
    }

    const expectedChecksumHex = blake2bHex(
        decodeBase16(payloadHex),
        undefined,
        32,
    ).slice(0, ADDRESS_CHECKSUM_HEX_LENGTH);

    if (
        checksumHex.length !== ADDRESS_CHECKSUM_HEX_LENGTH ||
        checksumHex !== expectedChecksumHex
    ) {
        return getInvalidResult(AddressValidationErrorCode.INVALID_CHECKSUM);
    }

    return { isValid: true };
};

export const isAddress = (address: string): address is Address => {
    return validateAddress(address).isValid;
};

export const isValidUrl = (url: string): boolean => validateUrl(url).isValid;

export const validateNodeApiProfile = (
    profile: unknown,
): { isValid: boolean; error?: string } => {
    if (profile === undefined || profile === null) {
        return { isValid: false, error: "Node API profile is required" };
    }

    if (!isNodeApiProfile(profile)) {
        return {
            isValid: false,
            error: `Node API profile must be one of: ${NODE_API_PROFILES.join(", ")}`,
        };
    }

    return { isValid: true };
};

export const validateNativeTokenDecimals = (
    decimals: unknown,
): { isValid: boolean; error?: string } => {
    if (decimals === undefined) {
        return { isValid: true };
    }

    if (!isNativeTokenDecimals(decimals)) {
        return {
            isValid: false,
            error: `Native token decimals must be an integer from 0 to ${MAX_NATIVE_TOKEN_DECIMALS}`,
        };
    }

    return { isValid: true };
};

export const validateNetworkShardId = (
    shardId: unknown,
): { isValid: boolean; error?: string } => {
    if (
        shardId !== undefined &&
        (typeof shardId !== "string" || !shardId.trim())
    ) {
        return {
            isValid: false,
            error: "Network shard id must be a non-empty string",
        };
    }

    return { isValid: true };
};

export const validateBlockNumber = (
    blockNumber: unknown,
): { isValid: boolean; error?: string } => {
    if (!isBlockNumber(blockNumber)) {
        return {
            isValid: false,
            error: "Block number must be a non-negative safe integer",
        };
    }

    return { isValid: true };
};

export const validateNetworkConfigUrls = (
    config: Partial<INetworkConfig>,
    {
        allowEmpty,
        rejectUndefinedRequiredUrls = false,
    }: { allowEmpty: boolean; rejectUndefinedRequiredUrls?: boolean },
): { isValid: boolean; error?: string } => {
    for (const field of NETWORK_URL_FIELDS) {
        const url: string | undefined = config[field];

        if (
            url === undefined &&
            rejectUndefinedRequiredUrls &&
            Object.prototype.hasOwnProperty.call(config, field)
        ) {
            return { isValid: false, error: `Invalid ${field}: URL is required` };
        }

        if (url === undefined) {
            continue;
        }

        if (allowEmpty && url.trim().length === 0) {
            continue;
        }

        const { isValid, error } = validateUrl(url);

        if (!isValid) {
            return { isValid: false, error: `Invalid ${field}: ${error}` };
        }
    }

    for (const field of NETWORK_SERVICE_URL_FIELDS) {
        const url: string | undefined = config[field];

        if (url === undefined) {
            continue;
        }

        const { isValid, error } = validateUrl(url);

        if (!isValid) {
            return { isValid: false, error: `Invalid ${field}: ${error}` };
        }
    }

    return { isValid: true };
};

export const validateNetworkName = (
    name: NetworkName,
): { isValid: boolean; error?: string } => {
    if (!isNonEmptyString(name)) {
        return { isValid: false, error: "Network name is required" };
    }

    return { isValid: true };
};

export const validateNetworkUniqueness = (
    name: NetworkName,
    config: INetworkConfig,
    otherRecords: INetworkRecordInput[],
): { isValid: boolean; error?: string } => {
    if (
        otherRecords.some((record: INetworkRecordInput) =>
            isSameNetworkConfig(record.config, config),
        )
    ) {
        return {
            isValid: false,
            error: "Network with the same config already exists",
        };
    }

    if (
        otherRecords.some((record: INetworkRecordInput) => record.name === name)
    ) {
        return {
            isValid: false,
            error: "Network with the same name already exists",
        };
    }

    return { isValid: true };
};

export const ensureValid = (
    { isValid, error }: { isValid: boolean; error?: string },
    { context }: IErrorContext,
): void => {
    if (!isValid) {
        throw new Error(`${context}: ${error}`);
    }
};

export const validatePositiveUint256 = (
    value: unknown,
    label: string = "Amount",
): { isValid: boolean; error?: string } => {
    if (typeof value !== "bigint") {
        return { isValid: false, error: `${label} must be a bigint` };
    }
    if (value <= 0n) {
        return { isValid: false, error: `${label} must be greater than zero` };
    }
    if (!isUint256(value)) {
        return { isValid: false, error: `${label} exceeds uint256` };
    }
    return { isValid: true };
};

export const validateValidatorOperationKind = (
    kind: unknown,
): { isValid: boolean; error?: string } =>
    kind === "bond" || kind === "withdraw"
        ? { isValid: true }
        : { isValid: false, error: "Unknown validator operation" };

export const validatePositiveAmount = (
    amount: bigint,
): { isValid: boolean; error?: string } => {
    if (amount <= 0n) {
        return { isValid: false, error: "Amount must be greater than zero" };
    }

    return { isValid: true };
};

export const validateReservationPayload = (
    payload: TCreateTransactionReservationPayload,
): { isValid: boolean; error?: string } => {
    const decimalsValidation: { isValid: boolean; error?: string } =
        validateNativeTokenDecimals(payload.nativeTokenDecimals);

    if (!decimalsValidation.isValid) {
        return decimalsValidation;
    }

    if (!payload.deployId.trim()) {
        return { isValid: false, error: "Deploy id is required" };
    }

    if (!validatePositiveAmount(payload.pendingAmount).isValid) {
        return {
            isValid: false,
            error: "Reserved amount must be greater than zero",
        };
    }

    if (payload.gasCost !== undefined && payload.gasCost < 0n) {
        return { isValid: false, error: "Gas cost must not be negative" };
    }

    if (
        payload.gasCost !== undefined &&
        payload.gasCost > payload.pendingAmount
    ) {
        return {
            isValid: false,
            error: "Gas cost must not exceed the reserved amount",
        };
    }

    if (payload.kind === "deploy") {
        return { isValid: true };
    }

    const recipient: AddressValidationResult = validateAddress(
        payload.details.to,
    );

    if (!recipient.isValid) {
        return {
            isValid: false,
            error: `Recipient address is invalid: ${recipient.errorCode}`,
        };
    }

    if (!validatePositiveAmount(payload.details.amount).isValid) {
        return {
            isValid: false,
            error: "Transfer amount must be greater than zero",
        };
    }

    const transferGasCost: bigint = payload.gasCost ?? GasFee.MAX;

    if (payload.details.amount + transferGasCost > payload.pendingAmount) {
        return {
            isValid: false,
            error: "Reserved amount must cover the transfer amount and gas cost",
        };
    }

    return { isValid: true };
};

export const validateReservationUpdateTarget = (
    currentReservation: ITransactionReservationInput,
    payload: TCreateTransactionReservationPayload,
): { isValid: boolean; error?: string } => {
    if (currentReservation.accountId !== payload.account.getId()) {
        return {
            isValid: false,
            error: "Reservation cannot be moved to another account",
        };
    }

    if (currentReservation.networkId !== payload.networkId) {
        return {
            isValid: false,
            error: "Reservation cannot be moved to another network",
        };
    }

    return { isValid: true };
};

const MIN_PHLO_VALUE: number = 1;
const MAX_PHLO_VALUE: number = Number.MAX_SAFE_INTEGER;

export interface IPhloPriceBounds {
    maxPhloPrice: bigint;
    minPhloPrice?: bigint;
    maxPhloLimit?: bigint | null;
}

export const validatePhloSettings = (
    { phloLimit, phloPrice }: Pick<TDeployDetails, "phloLimit" | "phloPrice">,
    {
        maxPhloPrice,
        minPhloPrice = BigInt(MIN_PHLO_VALUE),
        maxPhloLimit = null,
    }: IPhloPriceBounds,
): { isValid: boolean; error?: string } => {
    if (
        phloLimit !== undefined &&
        !isIntegerInRange(phloLimit, MIN_PHLO_VALUE, MAX_PHLO_VALUE)
    ) {
        return {
            isValid: false,
            error: "Phlo limit must be a positive safe integer",
        };
    }

    if (
        phloLimit !== undefined &&
        maxPhloLimit !== null &&
        BigInt(phloLimit) > maxPhloLimit
    ) {
        return {
            isValid: false,
            error: `Phlo limit ${phloLimit} must not be greater than the node maximum ${maxPhloLimit}`,
        };
    }

    if (phloPrice === undefined) {
        return { isValid: true };
    }

    if (
        !isUint256(phloPrice) ||
        BigInt(phloPrice) < BigInt(MIN_PHLO_VALUE) ||
        BigInt(phloPrice) > maxPhloPrice
    ) {
        return {
            isValid: false,
            error: `Phlo price must be a positive integer not greater than ${maxPhloPrice}`,
        };
    }

    if (BigInt(phloPrice) < minPhloPrice) {
        return {
            isValid: false,
            error: `Phlo price must not be less than the node minimum ${minPhloPrice}`,
        };
    }

    return { isValid: true };
};

export const validateDeployPayload = (
    { term, phloLimit, phloPrice, shardId }: TDeployDetails,
    phloPriceBounds: IPhloPriceBounds = {
        maxPhloPrice: MAX_CLASSIC_PHLO_PRICE,
    },
): { isValid: boolean; error?: string } => {
    if (!term.trim()) {
        return { isValid: false, error: "Deploy term must not be empty" };
    }

    const phloValidation: { isValid: boolean; error?: string } =
        validatePhloSettings({ phloLimit, phloPrice }, phloPriceBounds);

    if (!phloValidation.isValid) {
        return phloValidation;
    }

    if (shardId !== undefined && !shardId.trim()) {
        return { isValid: false, error: "Shard id must not be empty" };
    }

    return { isValid: true };
};

export const validateWalletKeyfile = (
    source: unknown,
): { isValid: boolean; error?: string } => {
    if (typeof source !== "object" || source === null) {
        return { isValid: false, error: "Keyfile is not an object" };
    }

    const keyfile = source as IWalletKeyfile;

    if (keyfile.type !== KeyfileTypes.WALLET) {
        return { isValid: false, error: "Keyfile has an unknown type" };
    }

    if (keyfile.version !== ASI_WALLET_KEYFILE_VERSION) {
        return {
            isValid: false,
            error: `Keyfile version ${keyfile.version} is not supported`,
        };
    }

    if (!Object.values(WalletTypes).includes(keyfile.walletType)) {
        return {
            isValid: false,
            error: "Keyfile has an unknown wallet type",
        };
    }

    if (!isEncryptedData(keyfile.encryptedPrivateData)) {
        return {
            isValid: false,
            error: "Keyfile has no encrypted private data",
        };
    }

    if (!isEncryptedData(keyfile.encryptedAccounts)) {
        return {
            isValid: false,
            error: "Keyfile has no encrypted accounts",
        };
    }

    return { isValid: true };
};

const validateKeyfileAccountIndex = (
    index: number | null,
    walletType: WalletTypes,
): { isValid: boolean; error?: string } => {
    if (walletType === WalletTypes.PRIVATE_KEY) {
        return index === null
            ? { isValid: true }
            : {
                  isValid: false,
                  error: "Private key keyfile account must have no index",
              };
    }

    if (
        index === null ||
        !isIntegerInRange(index, 0, Bip44Path.MAX_COMPONENT_VALUE)
    ) {
        return {
            isValid: false,
            error: `HD keyfile account index must be an integer between 0 and ${Bip44Path.MAX_COMPONENT_VALUE}`,
        };
    }

    return { isValid: true };
};

const validateKeyfileAccount = (
    { name, index, hidden }: IKeyfileWalletAccount,
    walletType: WalletTypes,
): { isValid: boolean; error?: string } => {
    const nameValidation = validateAccountName(name);
    if (!nameValidation.isValid) {
        return nameValidation;
    }

    if (
        hidden !== undefined &&
        (typeof hidden !== "boolean" ||
            (hidden && walletType !== WalletTypes.HD))
    ) {
        return { isValid: false, error: "Invalid keyfile account visibility" };
    }

    return validateKeyfileAccountIndex(index, walletType);
};

export const validateWalletKeyfileAccounts = (
    source: unknown,
    walletType: WalletTypes,
): { isValid: boolean; error?: string } => {
    if (
        !Array.isArray(source) ||
        !source.length ||
        !source.every(isKeyfileWalletAccount)
    ) {
        return { isValid: false, error: "Keyfile has no valid accounts" };
    }

    if (!validateWalletAccountCount(source.length).isValid) {
        return {
            isValid: false,
            error: `Keyfile must contain ${MAX_KEYFILE_ACCOUNTS} accounts or less`,
        };
    }

    if (walletType === WalletTypes.PRIVATE_KEY && source.length > 1) {
        return {
            isValid: false,
            error: "Private key keyfile must contain a single account",
        };
    }

    for (const account of source) {
        const accountValidation: { isValid: boolean; error?: string } =
            validateKeyfileAccount(account, walletType);

        if (!accountValidation.isValid) {
            return accountValidation;
        }
    }

    const indexes: (number | null)[] = source.map(
        (account: IKeyfileWalletAccount) => account.index,
    );

    if (new Set(indexes).size !== indexes.length) {
        return {
            isValid: false,
            error: "Keyfile contains duplicate accounts",
        };
    }

    return { isValid: true };
};

export const validateWalletKeyfileDerivationIndex = (
    nextDerivationIndex: unknown,
    walletType: WalletTypes,
): { isValid: boolean; error?: string } => {
    if (
        nextDerivationIndex !== undefined &&
        (walletType !== WalletTypes.HD ||
            !isValidNextDerivationIndex(nextDerivationIndex))
    ) {
        return { isValid: false, error: "Invalid next derivation index" };
    }

    return { isValid: true };
};

export const validateWalletKeyfileAccountsPayload = (
    source: unknown,
    walletType: WalletTypes,
): { isValid: boolean; error?: string } => {
    if (!isRecord(source)) {
        return { isValid: false, error: "Keyfile has no valid accounts" };
    }

    const { accounts, nextDerivationIndex } = source;

    const { isValid, error } = validateWalletKeyfileAccounts(
        accounts,
        walletType,
    );

    if (!isValid) {
        return { isValid: false, error };
    }

    return validateWalletKeyfileDerivationIndex(nextDerivationIndex, walletType);
};
