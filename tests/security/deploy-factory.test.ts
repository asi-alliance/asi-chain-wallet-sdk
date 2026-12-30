import assert from "node:assert/strict";
import test from "node:test";
import type { Address } from "@domains/Wallet";
import { escapeRholangString } from "@domains/Deploy/factory";
import {
    createRustCheckBalanceDeploy,
    createRustTransferDeploy,
} from "@domains/Deploy/factory/rust";

test("escapeRholangString escapes dangerous characters", () => {
    const raw = 'a"b\\c\nd\re\tf';
    const escaped = escapeRholangString(raw);

    assert.equal(escaped, 'a\\"b\\\\c\\nd\\re\\tf');
});

test("createRustCheckBalanceDeploy uses escaped address content", () => {
    const unsafeAddress =
        String.raw`1111abc" ) | @hack!("pwn") | ("` as Address;
    const deploy = createRustCheckBalanceDeploy(unsafeAddress);

    assert.ok(deploy.includes(String.raw`1111abc\" ) | @hack!(\"pwn\") | (\"`));
    assert.ok(!deploy.includes(String.raw`1111abc" ) | @hack!("pwn") | ("`));
});

test("createRustTransferDeploy escapes both addresses", () => {
    const fromAddress = String.raw`1111from"drop` as Address;
    const toAddress = String.raw`1111to"drop` as Address;
    const deploy = createRustTransferDeploy(fromAddress, toAddress, 1n);

    assert.ok(deploy.includes(String.raw`1111from\"drop`));
    assert.ok(deploy.includes(String.raw`1111to\"drop`));
    assert.ok(!deploy.includes(String.raw`1111from"drop`));
    assert.ok(!deploy.includes(String.raw`1111to"drop`));
});

test("createRustTransferDeploy rejects non-positive amounts", () => {
    const fromAddress = "1111from" as Address;
    const toAddress = "1111to" as Address;

    assert.throws(
        () => createRustTransferDeploy(fromAddress, toAddress, 0n),
        /greater than zero/,
    );
    assert.throws(
        () => createRustTransferDeploy(fromAddress, toAddress, -1n),
        /greater than zero/,
    );
});
