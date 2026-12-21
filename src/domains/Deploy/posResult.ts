export interface IPosResult {
    success: boolean;
    reason?: string;
}

type TRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is TRecord =>
    typeof value === "object" && value !== null;

const readExprData = (par: unknown, kind: string): unknown => {
    if (!isRecord(par)) {
        return undefined;
    }

    const expr: unknown = par[kind];

    return isRecord(expr) ? expr.data : undefined;
};

export const parsePosResult = (response: unknown): IPosResult => {
    const exprs: unknown = isRecord(response) ? response.expr : undefined;
    const tuple: unknown = Array.isArray(exprs)
        ? readExprData(exprs[0], "ExprTuple")
        : undefined;

    if (!Array.isArray(tuple)) {
        throw new Error("PoS result is missing at the deploy channel");
    }

    const verdict: unknown = readExprData(tuple[0], "ExprBool");

    if (typeof verdict !== "boolean") {
        throw new Error("PoS result has no boolean verdict");
    }

    if (verdict) {
        return { success: true };
    }

    const reason: unknown = readExprData(tuple[1], "ExprString");

    return typeof reason === "string"
        ? { success: false, reason }
        : { success: false };
};
