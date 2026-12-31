import Bip44Path from "@domains/Bip44Path";
import { MAX_NATIVE_TOKEN_DECIMALS } from "@config/index";
import {
    IHDSecret,
    IPrivateKeyCredentials,
    TStoredSecret,
} from "@domains/SecretsProvider";
import { TCreateHDPathWalletOptions } from "@domains/Wallet";
import {
    ISerializedTransactionReservationPrivateData,
    TRANSACTION_RESERVATION_KINDS,
    TSerializedTransactionReservationDetails,
} from "@domains/Transaction";
import {
    NETWORK_SERVICE_URL_FIELDS,
    NETWORK_URL_FIELDS,
    type IPersistedNetworkRecord,
    type NetworkId,
} from "@domains/Network";
import { NODE_API_PROFILES, NodeApiProfile } from "@domains/NodeApiProfile";
import {
    DEPLOY_ADMISSION_CODES,
    DEPLOY_QUEUE_CAUSES,
    DEPLOY_QUEUE_REFUSAL_CODES,
    DEPLOY_REJECTION_CODES,
    DEPLOY_VERDICT_STATUSES,
    DeployAdmissionCode,
    DeployQueueCause,
    DeployQueueRefusalCode,
    DeployRejectionCode,
    DeployStatus,
    DeployVerdictStatus,
} from "@domains/Deploy";
import MnemonicService from "@services/Mnemonic";
import { toUint8Array } from "@utils/codec";
import { CANONICAL_INTEGER_REGEX, MAX_UINT256 } from "@utils/constants";
import {
    isIntegerInRange,
    isPrivateKeyValid,
} from "@utils/validators/primitives";
import { validateUrl } from "@utils/validators/url";
import {
    isNonEmptyString,
    isRecord,
    isSerializedDecimal,
    isSerializedInteger,
    isValueInConst,
} from "./primitives";
import type { EncryptedData } from "@services/Crypto";
import type {
    IKeyfileAccount,
    IKeyfileWalletAccount,
} from "@services/KeyfileSerializer";

export const isCustomCreateHDWalletOptions = (
    options: TCreateHDPathWalletOptions,
): options is { customHDPath: Bip44Path } => {
    return "customHDPath" in options;
};

export const isPrivateKeySecretData = (
    secretData: IPrivateKeyCredentials | IHDSecret,
): secretData is IPrivateKeyCredentials => {
    return "privateKey" in secretData;
};

export const isNodeApiProfile = (value: unknown): value is NodeApiProfile => {
    return isValueInConst(value, NODE_API_PROFILES);
};

export const isDeployAdmissionCode = (
    value: unknown,
): value is DeployAdmissionCode => {
    return isValueInConst(value, DEPLOY_ADMISSION_CODES);
};

export const isDeployRejectionCode = (
    value: unknown,
): value is DeployRejectionCode => {
    return isValueInConst(value, DEPLOY_REJECTION_CODES);
};

export const isDeployQueueRefusalCode = (
    value: unknown,
): value is DeployQueueRefusalCode => {
    return isValueInConst(value, DEPLOY_QUEUE_REFUSAL_CODES);
};

export const isDeployQueueCause = (
    value: unknown,
): value is DeployQueueCause => {
    return isValueInConst(value, DEPLOY_QUEUE_CAUSES);
};

export const isDeployVerdictStatus = (
    value: unknown,
): value is DeployVerdictStatus => {
    return isValueInConst(value, DEPLOY_VERDICT_STATUSES);
};

export const isDeployTerminalStatus = (status: DeployStatus): boolean => {
    return status === DeployStatus.FINALIZED || isDeployVerdictStatus(status);
};

export const isNativeTokenDecimals = (value: unknown): value is number => {
    return (
        typeof value === "number" &&
        isIntegerInRange(value, 0, MAX_NATIVE_TOKEN_DECIMALS)
    );
};

const isStoredNetworkUrl = (value: unknown): boolean =>
    typeof value === "string" && validateUrl(value).isValid;

export const isRustCanarySetting = (
    value: unknown,
    profile: NodeApiProfile,
): value is boolean | undefined =>
    value === undefined || value === false ||
    (value === true && profile === NodeApiProfile.RUST);

export const isPersistedNetworkRecord = (
    value: unknown,
): value is IPersistedNetworkRecord => {
    // TODO(next-major): Require non-blank names after migrating legacy records.
    if (
        !isRecord(value) ||
        !isNonEmptyString(value.id) ||
        typeof value.name !== "string" ||
        !isRecord(value.config)
    ) {
        return false;
    }

    const config: Record<string, unknown> = value.config;

    return (
        isNodeApiProfile(config.nodeApiProfile) &&
        isRustCanarySetting(config.rustCanary, config.nodeApiProfile) &&
        (config.nativeTokenDecimals === undefined ||
            isNativeTokenDecimals(config.nativeTokenDecimals)) &&
        (config.shardId === undefined || isNonEmptyString(config.shardId)) &&
        NETWORK_URL_FIELDS.every((field) => isStoredNetworkUrl(config[field])) &&
        NETWORK_SERVICE_URL_FIELDS.every((field) => {
            const url: unknown = config[field];

            return url === undefined || isStoredNetworkUrl(url);
        })
    );
};

export const isBlockNumber = (value: unknown): value is number | string => {
    const blockNumber: unknown =
        typeof value === "string" && CANONICAL_INTEGER_REGEX.test(value)
            ? Number(value)
            : value;

    return (
        typeof blockNumber === "number" &&
        isIntegerInRange(blockNumber, 0, Number.MAX_SAFE_INTEGER)
    );
};

export const isUint256 = (
    value: unknown,
): value is number | string | bigint => {
    if (typeof value === "number") {
        return isIntegerInRange(value, 0, Number.MAX_SAFE_INTEGER);
    }

    if (typeof value === "string") {
        return (
            CANONICAL_INTEGER_REGEX.test(value) && BigInt(value) <= MAX_UINT256
        );
    }

    return typeof value === "bigint" && value >= 0n && value <= MAX_UINT256;
};

export const isPhloPrice = (
    value: unknown,
): value is number | string | bigint => isUint256(value) && BigInt(value) > 0n;

const isStoredPrivateKey = (value: unknown): boolean => {
    try {
        return isPrivateKeyValid(toUint8Array(value));
    } catch {
        return false;
    }
};

export const isStoredSecret = (value: unknown): value is TStoredSecret => {
    if (!isRecord(value)) {
        return false;
    }

    if ("privateKey" in value) {
        return isStoredPrivateKey(value.privateKey);
    }

    const { seed, rootHDPath } = value;

    return (
        typeof seed === "string" &&
        MnemonicService.isMnemonicValid(seed) &&
        typeof rootHDPath === "string" &&
        Bip44Path.isValid(rootHDPath)
    );
};

const isSerializedReservationDetails = (
    value: unknown,
): value is TSerializedTransactionReservationDetails => {
    if (!isRecord(value)) {
        return false;
    }

    if (
        typeof value.deployId !== "string" ||
        typeof value.timestamp !== "string" ||
        Number.isNaN(Date.parse(value.timestamp)) ||
        typeof value.from !== "string"
    ) {
        return false;
    }

    if ("to" in value && typeof value.to !== "string") {
        return false;
    }

    if ("amount" in value && !isSerializedDecimal(value.amount)) {
        return false;
    }

    if ("gasCost" in value && !isSerializedDecimal(value.gasCost)) {
        return false;
    }

    if ("contractCode" in value && typeof value.contractCode !== "string") {
        return false;
    }

    return true;
};

export const isSerializedReservationPrivateData = (
    value: unknown,
): value is ISerializedTransactionReservationPrivateData => {
    if (!isRecord(value)) {
        return false;
    }

    const { accountId, pendingAmount, expirationTime, kind, details } = value;

    if (
        "nativeTokenDecimals" in value &&
        !isNativeTokenDecimals(value.nativeTokenDecimals)
    ) {
        return false;
    }

    return (
        typeof accountId === "string" &&
        isSerializedInteger(pendingAmount) &&
        typeof expirationTime === "number" &&
        Number.isFinite(expirationTime) &&
        isValueInConst(kind, TRANSACTION_RESERVATION_KINDS) &&
        isSerializedReservationDetails(details)
    );
};

export const isRestorableReservationData = (
    value: unknown,
    networkId: NetworkId,
    knownNetworkIds: Set<NetworkId>,
): value is ISerializedTransactionReservationPrivateData => {
    if (!isSerializedReservationPrivateData(value)) {
        return false;
    }

    if (value.expirationTime <= Date.now()) {
        return false;
    }

    return knownNetworkIds.has(networkId);
};

export const isEncryptedData = (value: unknown): value is EncryptedData => {
    if (!isRecord(value)) {
        return false;
    }

    const { data, salt, iv, version } = value;

    return (
        typeof data === "string" &&
        typeof salt === "string" &&
        typeof iv === "string" &&
        typeof version === "number"
    );
};

export const isKeyfileAccount = (value: unknown): value is IKeyfileAccount => {
    if (!isRecord(value)) {
        return false;
    }

    const { name, address, index } = value;

    return (
        typeof name === "string" &&
        typeof address === "string" &&
        (index === null || typeof index === "number")
    );
};

export const isValidNextDerivationIndex = (value: unknown): value is number => {
    return (
        typeof value === "number" &&
        isIntegerInRange(value, 0, Bip44Path.MAX_COMPONENT_VALUE + 1)
    );
};

export const isKeyfileWalletAccount = (
    value: unknown,
): value is IKeyfileWalletAccount => {
    if (!isRecord(value)) {
        return false;
    }

    const { name, index } = value;

    return (
        typeof name === "string" &&
        (index === null || typeof index === "number")
    );
};
