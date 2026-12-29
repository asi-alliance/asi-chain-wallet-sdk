// Some observer responses omit the ID. When present it must match the requested hex.
export const matchesObserverDeployId = (actual: unknown, expected: string): boolean =>
    actual === undefined ||
    (typeof actual === "string" && actual.toLowerCase() === expected.toLowerCase());
