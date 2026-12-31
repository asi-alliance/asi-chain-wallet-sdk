import axios, { AxiosResponse } from "axios";
import {
    POWER_BASE,
    DIGITS_ONLY_REGEX,
    MAX_TIMER_DELAY_MS,
    MILLISECONDS_IN_SECOND,
} from "@utils/constants";
import {
    isPromiseLike,
    isRecord,
    isRecordWithMessage,
} from "@utils/guards/primitives";
import { isFieldCleared } from "@utils/validators/primitives";
import {
    INetworkConfig,
    NETWORK_CONFIG_FIELDS,
    NETWORK_CONNECTION_FIELDS,
    NETWORK_SERVICE_URL_FIELDS,
} from "@domains/Network";
import { TransactionType } from "@domains/Transaction";
import { CorruptedDataError, CorruptedDataSource } from "@domains/CustomError";
import { ITableRecord } from "@domains/TableService";
import { BASELINE_STORAGE_VERSION } from "@config/index";

export const genRandomHex = (size: number) =>
    [...Array(size)]
        .map(() => Math.floor(Math.random() * 16).toString(16))
        .join("");

export const generateRandomId = (): string => {
    return `res_${Date.now()}_${genRandomHex(8)}`;
};

const REGEX_THOUSANDS: RegExp = /[,\s]+/g;
const REGEX_AMOUNT_FORMAT: RegExp = /^\d+(?:\.\d+)?$/;
const REGEX_TRIM_TRAILING_ZEROS: RegExp = /(\.\d*?[1-9])0+$/;
const REGEX_DOT_ZERO: RegExp = /\.0+$/;
const REGEX_EXACT_AMOUNT_FORMAT: RegExp = /^(-?)(\d+)(?:\.(\d+))?$/;
const REGEX_NONZERO_DIGIT: RegExp = /[1-9]/;
const REGEX_TRAILING_SLASHES: RegExp = /\/+$/;

// TODO(next-major, Issue #218): make this function as strict as
// toExactAtomicAmount (reject inexact numbers and nonzero digits beyond
// decimals instead of truncating) or remove it in favor of toExactAtomicAmount.
/** @deprecated Use {@link toExactAtomicAmount} instead. */
export const toAtomicAmount = (
    amount: number | string,
    decimals: number,
): bigint => {
    const baseUnit: bigint = BigInt(POWER_BASE) ** BigInt(decimals);
    const currentDecimals: number = baseUnit.toString().length - 1;

    if (typeof amount === "number") {
        if (!Number.isFinite(amount)) {
            throw new Error("Invalid number");
        }
        amount = String(amount);
    }

    let amountString: string = String(amount).trim();

    if (!amountString.length) {
        throw new Error("Cannot process empty amount");
    }

    let isNegative: boolean = false;

    if (amountString.startsWith("-")) {
        isNegative = true;
        amountString = amountString.slice(1);
    }

    amountString = amountString.replace(REGEX_THOUSANDS, "");

    if (!REGEX_AMOUNT_FORMAT.test(amountString)) {
        throw new Error("Invalid amount format");
    }

    const [integerPartRaw, fractionRaw = ""]: string[] =
        amountString.split(".");
    const integerPart: string = integerPartRaw || "0";

    let fraction: string = fractionRaw;

    if (fraction.length > currentDecimals) {
        console.warn(
            `Fraction ${fraction} has more than allowed decimals; truncating`,
        );

        fraction = fraction.slice(0, currentDecimals);
    }

    fraction = fraction.padEnd(currentDecimals, "0");

    const result: bigint =
        BigInt(integerPart) * baseUnit + BigInt(fraction || "0");

    return isNegative ? -result : result;
};

export const toExactAtomicAmount = (
    amount: string,
    decimals: number,
): bigint => {
    if (!Number.isSafeInteger(decimals) || decimals < 0) {
        throw new RangeError("Decimals must be a non-negative safe integer");
    }

    const match: RegExpExecArray | null = REGEX_EXACT_AMOUNT_FORMAT.exec(
        amount.trim(),
    );

    if (!match) {
        throw new Error("Invalid amount format");
    }

    const [, sign, integerPart, fractionRaw = ""] = match;

    if (REGEX_NONZERO_DIGIT.test(fractionRaw.slice(decimals))) {
        throw new RangeError(`Amount has more than ${decimals} decimal places`);
    }

    const fraction: string = fractionRaw
        .slice(0, decimals)
        .padEnd(decimals, "0");

    const result: bigint =
        BigInt(integerPart) * BigInt(POWER_BASE) ** BigInt(decimals) +
        BigInt(fraction || "0");

    return sign ? -result : result;
};

const fromAtomicAmountToString = (
    atomicAmount: bigint,
    decimals: number,
): string => {
    const isNegative: boolean = atomicAmount < 0n;
    const normalizedAtomicAmount: bigint = isNegative
        ? -atomicAmount
        : atomicAmount;

    const baseUnit: bigint = BigInt(POWER_BASE) ** BigInt(decimals);

    const integerPart: bigint = normalizedAtomicAmount / baseUnit;
    const remainder: bigint = normalizedAtomicAmount % baseUnit;

    const baseString: string = baseUnit.toString();
    const currentDecimals: number = baseString.length - 1;

    const fraction: string = remainder
        .toString()
        .padStart(currentDecimals, "0");
    const sign: string = isNegative ? "-" : "";
    const resultSting: string = `${sign}${integerPart.toString()}.${fraction}`;

    return resultSting
        .replace(REGEX_TRIM_TRAILING_ZEROS, "$1")
        .replace(REGEX_DOT_ZERO, "");
};

export const fromAtomicAmountToNumber = (
    atomicAmount: bigint,
    decimals: number,
): number => {
    const baseUnit: bigint = BigInt(POWER_BASE) ** BigInt(decimals);

    const integerPart: bigint = atomicAmount / baseUnit;
    const remainder: bigint = atomicAmount % baseUnit;

    if (integerPart > BigInt(Number.MAX_SAFE_INTEGER)) {
        console.warn(
            "Integer part exceeds Number.MAX_SAFE_INTEGER; returning imprecise Number",
        );

        return Number(fromAtomicAmountToString(atomicAmount, decimals));
    }

    return Number(integerPart) + Number(remainder) / Number(baseUnit);
};

export const fromAtomicAmount = fromAtomicAmountToString;

export const parseAtomicAmount = (value: unknown): bigint | null => {
    if (typeof value === "number") {
        return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
    }

    if (typeof value === "string" && DIGITS_ONLY_REGEX.test(value)) {
        return BigInt(value);
    }

    return null;
};

export type IUrlValue = string | number | boolean | undefined;

export interface IUrlParams {
    path?: Record<string, IUrlValue>;
    pathSegments?: IUrlValue[];
    query?: Record<string, IUrlValue | undefined | null>;
}

export const buildUrl = (
    pathPrefix: string,
    params: IUrlParams = {},
): string => {
    let url = pathPrefix;

    Object.entries(params.path ?? {}).forEach(([key, value]) => {
        if (value === undefined) {
            return;
        }

        url = url.replace(`:${key}`, encodeURIComponent(String(value)));
    });

    params.pathSegments?.forEach((segment) => {
        if (segment === undefined || segment === "") {
            return;
        }

        url = `${url.replace(REGEX_TRAILING_SLASHES, "")}/${encodeURIComponent(String(segment))}`;
    });

    const query = new URLSearchParams();

    Object.entries(params.query ?? {}).forEach(([key, value]) => {
        if (value === null || value === undefined) {
            return;
        }

        query.append(key, String(value));
    });

    const queryString = query.toString();

    return queryString ? `${url}?${queryString}` : url;
};

export function normalizeAddress(address: string | undefined): string {
    return address?.trim().toLowerCase() ?? "";
}

export function isSameAddress(
    address: string | undefined,
    other: string | undefined,
): boolean {
    const normalized: string = normalizeAddress(address);

    return normalized !== "" && normalized === normalizeAddress(other);
}

export function resolveTransferType(
    from: string,
    viewerAddress: string,
): TransactionType {
    return isSameAddress(from, viewerAddress) ? "send" : "receive";
}

export const getErrorMessage = (error: unknown, fallback: string): string => {
    if (typeof error === "string" && error.trim()) {
        return error;
    }

    if (error instanceof Error) {
        return error.message.trim() || error.name || fallback;
    }

    if (isRecordWithMessage(error)) {
        return error.message;
    }

    return fallback;
};

export const getErrorResponse = (
    error: unknown,
): AxiosResponse | undefined => {
    return axios.isAxiosError(error) ? error.response : undefined;
};

export const getResponseDataField = (
    response: AxiosResponse | undefined,
    field: string,
): unknown => {
    return isRecord(response?.data) ? response.data[field] : undefined;
};

export const parseRetryAfterMs = (
    value: unknown,
    now: number = Date.now(),
): number | undefined => {
    if (typeof value !== "string" && typeof value !== "number") {
        return undefined;
    }

    const text: string = String(value).trim();

    if (DIGITS_ONLY_REGEX.test(text)) {
        return Number(text) * MILLISECONDS_IN_SECOND;
    }

    const retryAt: number = Date.parse(text);

    return Number.isNaN(retryAt) ? undefined : Math.max(0, retryAt - now);
};

export const parseDecryptedJson = <T>(
    payload: string,
    source: CorruptedDataSource,
    isExpectedStructure: (value: unknown) => value is T,
): T => {
    let parsed: unknown;

    try {
        parsed = JSON.parse(payload);
    } catch {
        throw new CorruptedDataError(source);
    }

    if (!isExpectedStructure(parsed)) {
        throw new CorruptedDataError(source);
    }

    return parsed;
};

export const runProtected = (
    run: () => void | Promise<void>,
    onFailure: (error: unknown) => void,
): void => {
    try {
        const result: unknown = run();

        if (isPromiseLike(result)) {
            Promise.resolve(result).catch(onFailure);
        }
    } catch (error: unknown) {
        onFailure(error);
    }
};

export type TCancelTimer = () => void;

export const setLongTimeout = (
    callback: () => void,
    delayMs: number,
): TCancelTimer => {
    const deadline: number = Date.now() + delayMs;

    let timer: ReturnType<typeof setTimeout>;

    const schedule = (): void => {
        const remaining: number = deadline - Date.now();

        timer =
            remaining > MAX_TIMER_DELAY_MS
                ? setTimeout(schedule, MAX_TIMER_DELAY_MS)
                : setTimeout(callback, remaining);
    };

    schedule();

    return () => clearTimeout(timer);
};

export interface IFieldSelection<T, V> {
    selected: T[];
    missingValues: V[];
}

export const selectByField = <T, K extends keyof T>(
    items: T[],
    field: K,
    values: readonly T[K][],
): IFieldSelection<T, T[K]> => {
    const requestedValues: Set<T[K]> = new Set(values);

    const selected: T[] = items.filter((item: T) =>
        requestedValues.has(item[field]),
    );

    const selectedValues: Set<T[K]> = new Set(
        selected.map((item: T) => item[field]),
    );

    const missingValues: T[K][] = Array.from(requestedValues).filter(
        (value: T[K]) => !selectedValues.has(value),
    );

    return { selected, missingValues };
};

const isNetworkFieldChanged = (
    fields: (keyof INetworkConfig)[],
    current: INetworkConfig,
    update?: Partial<INetworkConfig>,
): boolean => {
    if (!update) {
        return false;
    }

    return fields.some(
        (field: keyof INetworkConfig) =>
            update[field] !== current[field] &&
            (update[field] !== undefined ||
                ((field === "shardId" || field === "rustCanary") &&
                    Object.prototype.hasOwnProperty.call(update, field))),
    );
};

export const isNetworkConfigChanged = (
    current: INetworkConfig,
    update?: Partial<INetworkConfig>,
): boolean => {
    if (!update) {
        return false;
    }

    return (
        isNetworkFieldChanged(NETWORK_CONFIG_FIELDS, current, update) ||
        NETWORK_SERVICE_URL_FIELDS.some(
            (field: keyof INetworkConfig) =>
                isFieldCleared(current, update, field),
        )
    );
};

export const isNetworkConnectionChanged = (
    current: INetworkConfig,
    update?: Partial<INetworkConfig>,
): boolean =>
    isNetworkFieldChanged(NETWORK_CONNECTION_FIELDS, current, update);

export const isSameNetworkConfig = (
    first: INetworkConfig,
    second: INetworkConfig,
): boolean =>
    NETWORK_CONNECTION_FIELDS.every(
        (field: keyof INetworkConfig) => field === "rustCanary"
            ? (first.rustCanary ?? false) === (second.rustCanary ?? false)
            : first[field] === second[field],
    ) && first.nativeTokenDecimals === second.nativeTokenDecimals;

export const withSchemaVersion = <T extends ITableRecord>(record: T): T => ({
    ...record,
    schemaVersion: record.schemaVersion ?? BASELINE_STORAGE_VERSION,
});
