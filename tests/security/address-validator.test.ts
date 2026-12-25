import assert from "node:assert/strict";
import test from "node:test";
import { MAX_KEYFILE_ACCOUNT_NAME_LENGTH } from "@config/index";
import WalletsService from "@services/Wallets";
import KeysManager from "@services/KeysManager";
import {
    isAddress,
    validateAddress,
    validateAccountName,
    AddressValidationErrorCode,
} from "@utils/validators";

test("isAddress accepts SDK-derived addresses", () => {
    const { privateKey } = KeysManager.generateKeyPair();
    const { address } = WalletsService.createWallet(privateKey);

    assert.equal(isAddress(address), true);
});

test("isAddress rejects checksum-tampered addresses", () => {
    const { privateKey } = KeysManager.generateKeyPair();
    const { address } = WalletsService.createWallet(privateKey);

    const lastChar = address[address.length - 1];
    const replacement = lastChar === "1" ? "2" : "1";
    const tamperedAddress = `${address.slice(0, -1)}${replacement}`;

    assert.equal(isAddress(tamperedAddress), false);
});

test("isAddress rejects malformed strings", () => {
    assert.equal(isAddress("1111invalid!"), false);
    assert.equal(isAddress("1111short"), false);
});

test("validateAddress returns deterministic error codes", () => {
    const invalidPrefix = validateAddress("2222abc");
    assert.equal(invalidPrefix.isValid, false);
    assert.equal(
        invalidPrefix.errorCode,
        AddressValidationErrorCode.INVALID_PREFIX,
    );

    const invalidLength = validateAddress("1111short");
    assert.equal(invalidLength.isValid, false);
    assert.equal(
        invalidLength.errorCode,
        AddressValidationErrorCode.INVALID_LENGTH,
    );

    const tooLongAddress = validateAddress(`1111${"A".repeat(51)}`);
    assert.equal(tooLongAddress.isValid, false);
    assert.equal(
        tooLongAddress.errorCode,
        AddressValidationErrorCode.INVALID_LENGTH,
    );

    const invalidAlphabet = validateAddress(
        "1111AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA!",
    );
    assert.equal(invalidAlphabet.isValid, false);
    assert.equal(
        invalidAlphabet.errorCode,
        AddressValidationErrorCode.INVALID_ALPHABET,
    );

    const invalidBase58 = validateAddress(`1111${"0OIl".repeat(12)}`);
    assert.equal(invalidBase58.isValid, false);
    assert.equal(
        invalidBase58.errorCode,
        AddressValidationErrorCode.INVALID_BASE58,
    );

    const invalidHexLength = validateAddress(`1111${"1".repeat(46)}`);
    assert.equal(invalidHexLength.isValid, false);
    assert.equal(
        invalidHexLength.errorCode,
        AddressValidationErrorCode.INVALID_HEX_LENGTH,
    );
});

test("validateAccountName enforces the shared account name bounds", () => {
    const required = validateAccountName("   ");
    assert.equal(required.isValid, false);
    assert.equal(required.error, "Account name is required");

    const tooLongName: string = "a".repeat(MAX_KEYFILE_ACCOUNT_NAME_LENGTH + 1);
    const tooLong = validateAccountName(tooLongName);
    assert.equal(tooLong.isValid, false);
    assert.equal(
        tooLong.error,
        `Account name must be ${MAX_KEYFILE_ACCOUNT_NAME_LENGTH} characters or less`,
    );

    const maxLengthName: string =
        "a".repeat(MAX_KEYFILE_ACCOUNT_NAME_LENGTH - 1) + "/";
    const valid = validateAccountName(maxLengthName);
    assert.equal(valid.isValid, true);

    assert.equal(validateAccountName("a".repeat(30), 30).isValid, true);

    const customLimit = validateAccountName("a".repeat(31), 30);
    assert.equal(customLimit.isValid, false);
    assert.equal(customLimit.error, "Account name must be 30 characters or less");

    assert.deepEqual(
        validateAccountName(tooLongName, MAX_KEYFILE_ACCOUNT_NAME_LENGTH + 1),
        tooLong,
    );
});
