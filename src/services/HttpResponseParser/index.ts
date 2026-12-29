import JsonTextScanner, {
    type IJsonPropertyNumberReplacer,
} from "@services/JsonTextScanner";

const REGEX_JSON_INTEGER: RegExp = /^-?\d+$/;

export default class HttpResponseParser {
    private static readonly exploreIntegerReplacer: IJsonPropertyNumberReplacer = {
        paths: [
            ["expr", null, "ExprInt", "data"],
            ["expr", null, "ExprBigInt", "data"],
        ],
        replaceNumber: HttpResponseParser.quoteNonCanonicalSafeInteger,
    };

    private static quoteUnsafeInteger(token: string): string {
        if (
            !REGEX_JSON_INTEGER.test(token) ||
            Number.isSafeInteger(Number(token))
        ) {
            return token;
        }

        return `"${token}"`;
    }

    private static quoteNonCanonicalSafeInteger(token: string): string {
        if (REGEX_JSON_INTEGER.test(token)) {
            return token;
        }

        const value: number = Number(token);

        return Number.isSafeInteger(value) && value >= 0 ? `"${token}"` : token;
    }

    private static parseResponse(
        data: unknown,
        propertyNumberReplacer?: IJsonPropertyNumberReplacer,
    ): unknown {
        if (typeof data !== "string") {
            return data;
        }

        try {
            const parsed: unknown = propertyNumberReplacer
                ? JSON.parse(data)
                : undefined;
            const transformed: string =
                JsonTextScanner.replaceNumbersOutsideStrings(
                    data,
                    HttpResponseParser.quoteUnsafeInteger,
                    propertyNumberReplacer,
                );

            return propertyNumberReplacer && transformed === data
                ? parsed
                : JSON.parse(transformed);
        } catch {
            return data;
        }
    }

    public static parseWithBigIntegersAsStrings(data: unknown): unknown {
        return HttpResponseParser.parseResponse(data);
    }

    public static parseExploratoryDeployResponse(data: unknown): unknown {
        return HttpResponseParser.parseResponse(
            data,
            HttpResponseParser.exploreIntegerReplacer,
        );
    }
}
