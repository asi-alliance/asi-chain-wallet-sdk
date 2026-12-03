import JsonTextScanner, {
    IJsonNumberContext,
} from "@services/JsonTextScanner";

const REGEX_JSON_INTEGER: RegExp = /^-?\d+$/;

const EXPR_DATA_KEY: string = "data";
const INTEGER_EXPR_KEYS: ReadonlySet<string> = new Set([
    "ExprInt",
    "ExprBigInt",
]);

export default class HttpResponseParser {
    private static quoteNonCanonicalInteger(
        token: string,
        context: IJsonNumberContext,
    ): string {
        const value: number = Number(token);

        if (REGEX_JSON_INTEGER.test(token)) {
            return Number.isSafeInteger(value) ? token : `"${token}"`;
        }

        // Balances are non-negative integers carried in ExprInt.data and
        // ExprBigInt.data. A token such as 1.0 or 1e2 is not a canonical
        // integer literal; quote it so amount validation receives the source
        // text instead of a rounded Number. Floats and other numeric fields,
        // such as ExprFloat.data and faultTolerance, keep their number type.
        return context.key === EXPR_DATA_KEY &&
            context.parentKey !== null &&
            INTEGER_EXPR_KEYS.has(context.parentKey) &&
            Number.isSafeInteger(value) &&
            value >= 0
            ? `"${token}"`
            : token;
    }

    public static parseWithBigIntegersAsStrings(data: unknown): unknown {
        if (typeof data !== "string") {
            return data;
        }

        try {
            return JSON.parse(
                JsonTextScanner.replaceNumbersOutsideStrings(
                    data,
                    HttpResponseParser.quoteNonCanonicalInteger,
                ),
            );
        } catch {
            return data;
        }
    }
}
