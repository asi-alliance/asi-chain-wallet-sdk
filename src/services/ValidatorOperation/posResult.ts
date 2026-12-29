import type { TPosResult } from "@domains/Deploy/posResult";
import { isRecord } from "@utils/guards";

export class UnverifiedPosBlockError extends Error {}

const readExprData = (par: unknown, kind: string): unknown => {
    if (!isRecord(par) || Object.keys(par).length !== 1) {
        return undefined;
    }

    const expr: unknown = par[kind];

    return isRecord(expr) && Object.keys(expr).length === 1 ? expr.data : undefined;
};

// Accept an empty placeholder or one recognized scalar, never another verdict.
const isSuccessPayload = (value: unknown): boolean => {
    if (!isRecord(value) || Array.isArray(value)) return false;
    const [kind] = Object.keys(value);
    if (kind === undefined) return true;

    const data = readExprData(value, kind);
    switch (kind) {
        case "ExprString":
            return typeof data === "string";
        case "ExprInt":
        case "ExprBigInt":
            // The HTTP parser preserves integers outside the safe range as strings.
            return Number.isSafeInteger(data) ||
                (typeof data === "string" && /^(0|-?[1-9]\d*)$/.test(data));
        default:
            return false;
    }
};

export const parsePosResult = (response: unknown, blockHash?: string): TPosResult => {
    if (!isRecord(response) || response.error !== undefined) {
        throw new Error("PoS result is missing at the deploy channel");
    }

    const { block, expr: exprs } = response;
    if ((blockHash !== undefined || block !== undefined) && (
        !isRecord(block) || Array.isArray(block) ||
        (blockHash !== undefined && block.blockHash !== blockHash) ||
        (block.isFinalized !== undefined && block.isFinalized !== true)
    )) {
        throw new UnverifiedPosBlockError("Unexpected block in the PoS result");
    }

    const tuple: unknown = Array.isArray(exprs) && exprs.length === 1
        ? readExprData(exprs[0], "ExprTuple")
        : undefined;

    if (!Array.isArray(tuple) || tuple.length > 2) {
        throw new Error("PoS result is missing at the deploy channel");
    }

    const verdict: unknown = readExprData(tuple[0], "ExprBool");

    if (typeof verdict !== "boolean") {
        throw new Error("PoS result has no boolean verdict");
    }

    if (tuple.length === 1) {
        return verdict ? { success: true } : { success: false };
    }

    if (verdict) {
        if (!isSuccessPayload(tuple[1])) throw new Error("Unexpected PoS result payload");
        return { success: true };
    }

    const reason = readExprData(tuple[1], "ExprString");
    if (typeof reason !== "string") throw new Error("Unexpected PoS result payload");
    return { success: false, reason };
};
