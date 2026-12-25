const REGEX_JSON_QUOTE_OR_NUMBER: RegExp =
    /"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
const REGEX_JSON_STRUCTURE_OR_NUMBER: RegExp =
    /["{}]|\[|\]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
const REGEX_JSON_KEY_SEPARATOR: RegExp = /[ \t\r\n]*:/y;

export type TJsonNumberReplacer = (token: string) => string;
type TJsonPathSegment = string | null;

export interface IJsonPropertyNumberReplacer {
    paths: readonly (readonly TJsonPathSegment[])[];
    replaceNumber: TJsonNumberReplacer;
}

interface IJsonContainer {
    readonly isObject: boolean;
    readonly key: TJsonPathSegment;
    propertyKey: string | null;
}

export default class JsonTextScanner {
    private static findStringEnd(
        json: string,
        openingQuoteIndex: number,
    ): number {
        let index: number = openingQuoteIndex + 1;

        while (index < json.length) {
            if (json[index] === "\\") {
                index += 2;
                continue;
            }

            if (json[index] === '"') {
                return index + 1;
            }

            index += 1;
        }

        return json.length;
    }

    private static readObjectKey(
        json: string,
        openingQuoteIndex: number,
        endIndex: number,
    ): string | null {
        REGEX_JSON_KEY_SEPARATOR.lastIndex = endIndex;

        if (!REGEX_JSON_KEY_SEPARATOR.test(json)) {
            return null;
        }

        return JSON.parse(json.slice(openingQuoteIndex, endIndex));
    }

    private static matchesPropertyPath(
        containers: readonly IJsonContainer[],
        propertyKey: string,
        path: readonly TJsonPathSegment[],
    ): boolean {
        if (
            path.length !== containers.length ||
            path[path.length - 1] !== propertyKey
        ) {
            return false;
        }

        return path
            .slice(0, -1)
            .every((key, index) => key === containers[index + 1].key);
    }

    public static replaceNumbersOutsideStrings(
        json: string,
        replaceNumber: TJsonNumberReplacer,
        propertyNumberReplacer?: IJsonPropertyNumberReplacer,
    ): string {
        const parts: string[] = [];
        const containers: IJsonContainer[] | undefined = propertyNumberReplacer
            ? []
            : undefined;
        const pattern: RegExp = containers
            ? REGEX_JSON_STRUCTURE_OR_NUMBER
            : REGEX_JSON_QUOTE_OR_NUMBER;
        let copiedUntil: number = 0;

        pattern.lastIndex = 0;

        for (
            let match: RegExpExecArray | null = pattern.exec(json);
            match !== null;
            match = pattern.exec(json)
        ) {
            const token: string = match[0];
            const container: IJsonContainer | undefined = containers
                ? containers[containers.length - 1]
                : undefined;

            if (token === '"') {
                const endIndex: number = JsonTextScanner.findStringEnd(
                    json,
                    match.index,
                );

                if (container?.isObject) {
                    container.propertyKey = JsonTextScanner.readObjectKey(
                        json,
                        match.index,
                        endIndex,
                    );
                }

                pattern.lastIndex = endIndex;
                continue;
            }

            if (token === "{" || token === "[") {
                containers?.push({
                    isObject: token === "{",
                    key: container?.propertyKey ?? null,
                    propertyKey: null,
                });

                if (container) {
                    container.propertyKey = null;
                }

                continue;
            }

            if (token === "}" || token === "]") {
                containers?.pop();
                continue;
            }

            let replacement: string = replaceNumber(token);
            const propertyKey: string | null = container?.propertyKey ?? null;

            if (container) {
                container.propertyKey = null;
            }

            if (
                replacement === token &&
                containers &&
                propertyNumberReplacer &&
                propertyKey !== null &&
                propertyNumberReplacer.paths.some((path) =>
                    JsonTextScanner.matchesPropertyPath(
                        containers,
                        propertyKey,
                        path,
                    ),
                )
            ) {
                replacement = propertyNumberReplacer.replaceNumber(token);
            }

            if (replacement === token) {
                continue;
            }

            parts.push(json.slice(copiedUntil, match.index), replacement);
            copiedUntil = pattern.lastIndex;
        }

        if (parts.length === 0) {
            return json;
        }

        parts.push(json.slice(copiedUntil));

        return parts.join("");
    }
}
