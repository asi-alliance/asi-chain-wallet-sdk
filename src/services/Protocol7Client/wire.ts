import HttpResponseParser from "@services/HttpResponseParser";
import { MAX_UINT256 } from "@utils/constants";
import { isRecord } from "@utils/guards";

export const MAX_U64 = (1n << 64n) - 1n;

export function baseUrl(input: string): string {
    const url = new URL(input);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (
        !(url.protocol === "https:" || (url.protocol === "http:" && loopback)) ||
        url.username || url.password || input.includes("?") || input.includes("#")
    ) {
        throw new Error("Expected an HTTPS node base URL or HTTP loopback");
    }
    return url.href.replace(/\/+$/, "");
}

export function record(value: unknown): Record<string, unknown> {
    if (!isRecord(value) || Array.isArray(value)) {
        throw new Error("Expected a Protocol 7 response object");
    }
    return value;
}

export function hash(value: unknown): string {
    if (typeof value !== "string" || !/^[0-9a-f]{64}$/i.test(value)) {
        throw new Error("Expected a full block hash");
    }
    return value.toLowerCase();
}

export function deployId(value: unknown): string {
    if (typeof value !== "string" || !/^(?:[0-9a-f]{2}){50,80}$/i.test(value)) {
        throw new Error("Invalid deploy ID");
    }
    return value.toLowerCase();
}

export function uint(value: unknown, maximum: bigint = MAX_UINT256): bigint {
    if (
        !(typeof value === "number" && Number.isSafeInteger(value)) &&
        !(typeof value === "string" && /^(?:0|[1-9]\d{0,77})$/.test(value))
    ) {
        throw new Error("Expected an exact non-negative integer");
    }
    const result = BigInt(value);
    if (result < 0n || result > maximum) {
        throw new Error("Value outside the supported integer range");
    }
    return result;
}

export function blockInfo(block: unknown): Record<string, unknown> {
    const value = record(block);
    return "blockInfo" in value ? record(value.blockInfo) : value;
}

export function finalized(block: unknown) {
    const info = blockInfo(block);
    if (info.isFinalized !== true) {
        throw new Error("Observer did not confirm block finality");
    }
    return { hash: hash(info.blockHash), height: uint(info.blockNumber, MAX_U64) };
}

export function expression(reply: unknown, expectedHash: string) {
    const { block, expr } = record(reply);
    if (hash(blockInfo(block).blockHash) !== expectedHash) {
        throw new Error("Unexpected post-state block hash");
    }
    if (!Array.isArray(expr) || expr.length > 1) {
        throw new Error("Invalid post-state results");
    }
    if (expr.length === 0) return undefined;
    const entries = Object.entries(record(expr[0]));
    if (entries.length !== 1) {
        throw new Error("Ambiguous post-state result");
    }
    const [type, payload] = entries[0];
    return { type, data: record(payload).data };
}

// Keep the validator path prefix. A signed POST must not follow redirects
// or be repeated if the response is lost.
export async function request(
    base: string,
    path: string,
    body?: unknown,
): Promise<unknown> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    try {
        const response = await fetch(`${base}/api/${path}`, {
            method: body === undefined ? "GET" : "POST",
            headers: body === undefined ? {} : { "Content-Type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: controller.signal,
            redirect: "error",
            credentials: "omit",
            cache: "no-store",
        });
        if (response.status === 404 && path.startsWith("deploy-finalization-status/")) {
            return { state: "Pending" };
        }
        if (!response.ok) {
            throw new Error(`Protocol 7 HTTP ${response.status}`);
        }
        return HttpResponseParser.parseExploratoryDeployResponse(await response.text());
    } finally {
        clearTimeout(timeout);
    }
}
