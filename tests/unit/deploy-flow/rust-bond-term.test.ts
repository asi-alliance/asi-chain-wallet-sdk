import test from "node:test";
import assert from "node:assert/strict";

import {
    createRustBondDeploy,
    createRustWithdrawDeploy,
} from "@domains/Deploy/factory/rust";
import { MAX_INT64, MAX_UINT256 } from "@utils/constants";

const ONE_THOUSAND_ASI: bigint = 1000n * 10n ** 18n;

const BOND_CALL_REGEX: RegExp =
    /@PoS!\("bond", \*deployerId, ([0-9]+n), \*resultCh\)/u;
const WITHDRAW_CALL: string = '@PoS!("withdraw", *deployerId, *resultCh)';
const POS_REGISTRY_LOOKUP: string = "rho:system:pos";
const VERDICT_CHANNEL_WRITE: string = "deployId!(result)";

const BOND_STAKES: bigint[] = [
    1n,
    MAX_INT64,
    MAX_INT64 + 1n,
    ONE_THOUSAND_ASI,
    MAX_UINT256,
];

test("rust bond terms use an exact BigInt literal for the stake", () => {
    for (const stake of BOND_STAKES) {
        const term: string = createRustBondDeploy(stake);

        assert.equal(BOND_CALL_REGEX.exec(term)?.[1], `${stake}n`);
    }
});

test("rust bond terms reject invalid stakes", () => {
    assert.throws(() => createRustBondDeploy(0n), /must be greater than zero/);
    assert.throws(() => createRustBondDeploy(-1n), /must be greater than zero/);
    assert.throws(
        () => createRustBondDeploy(MAX_UINT256 + 1n),
        /exceeds uint256/,
    );
    assert.throws(
        () => createRustBondDeploy(1 as unknown as bigint),
        /must be a bigint/,
    );
});

test("rust bond and withdraw terms report the PoS result on deployId", () => {
    const bondTerm: string = createRustBondDeploy(ONE_THOUSAND_ASI);
    const withdrawTerm: string = createRustWithdrawDeploy();

    for (const term of [bondTerm, withdrawTerm]) {
        assert.ok(term.includes(POS_REGISTRY_LOOKUP));
        assert.ok(term.includes(VERDICT_CHANNEL_WRITE));
    }

    assert.ok(withdrawTerm.includes(WITHDRAW_CALL));
});
