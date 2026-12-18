const REGEX_JSON_NUMBER: RegExp = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

export interface IJsonNumberContext {
    key: string | null;
    parentKey: string | null;
}

export type TJsonNumberReplacer = (
    token: string,
    context: IJsonNumberContext,
) => string;

interface IJsonContainer {
    isObject: boolean;
    parentKey: string | null;
    key: string | null;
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

    private static readString(
        json: string,
        openingQuoteIndex: number,
        endIndex: number,
    ): string | null {
        try {
            const value: unknown = JSON.parse(
                json.slice(openingQuoteIndex, endIndex),
            );

            return typeof value === "string" ? value : null;
        } catch {
            return null;
        }
    }

    private static consumeKey(
        container: IJsonContainer | undefined,
    ): string | null {
        if (!container?.isObject) {
            return null;
        }

        const key: string | null = container.key;

        container.key = null;

        return key;
    }

    public static replaceNumbersOutsideStrings(
        json: string,
        replaceNumber: TJsonNumberReplacer,
    ): string {
        const parts: string[] = [];
        const containers: IJsonContainer[] = [];
        let copiedUntil: number = 0;
        let index: number = 0;

        while (index < json.length) {
            const character: string = json[index];
            const container: IJsonContainer | undefined =
                containers[containers.length - 1];

            if (character === '"') {
                const stringEnd: number =
                    JsonTextScanner.findStringEnd(json, index);
                let nextIndex: number = stringEnd;

                while (nextIndex < json.length && /\s/.test(json[nextIndex])) {
                    nextIndex += 1;
                }

                if (json[nextIndex] === ":" && container?.isObject) {
                    const key: string | null = JsonTextScanner.readString(
                        json,
                        index,
                        stringEnd,
                    );

                    if (key !== null) {
                        container.key = key;
                    }
                } else if (container?.isObject) {
                    container.key = null;
                }

                index = stringEnd;
                continue;
            }

            if (character === "{") {
                containers.push({
                    isObject: true,
                    parentKey: JsonTextScanner.consumeKey(container),
                    key: null,
                });
                index += 1;
                continue;
            }

            if (character === "[") {
                JsonTextScanner.consumeKey(container);
                containers.push({
                    isObject: false,
                    parentKey: null,
                    key: null,
                });
                index += 1;
                continue;
            }

            if (character === "}" || character === "]") {
                containers.pop();
                index += 1;
                continue;
            }

            if (
                character === "-" ||
                (character >= "0" && character <= "9")
            ) {
                REGEX_JSON_NUMBER.lastIndex = index;

                const match: RegExpExecArray | null =
                    REGEX_JSON_NUMBER.exec(json);

                if (match === null) {
                    index += 1;
                    continue;
                }

                const token: string = match[0];
                const replacement: string = replaceNumber(token, {
                    key: container?.isObject ? container.key : null,
                    parentKey: container?.isObject
                        ? container.parentKey
                        : null,
                });

                if (container?.isObject) {
                    container.key = null;
                }

                if (replacement !== token) {
                    parts.push(json.slice(copiedUntil, index), replacement);
                    copiedUntil = index + token.length;
                }

                index += token.length;
                continue;
            }

            index += 1;
        }

        if (parts.length === 0) {
            return json;
        }

        parts.push(json.slice(copiedUntil));

        return parts.join("");
    }
}
