import test from "node:test";
import assert from "node:assert/strict";

import { ExportFormat } from "@config/index";
import { NetworkId } from "@domains/Network";
import { Transaction } from "@domains/Transaction";
import ExportKeyfileService from "@services/ExportKeyfileService";

const NETWORK_ID: NetworkId = "test-network";
const TIMESTAMP: Date = new Date("2026-07-31T12:34:56.000Z");

const CSV_HEADER: string =
    '"Date","Time","Type","Status","From","To","Amount","Gas Cost",' +
    '"Deploy ID","Block Hash","Network ID"';
const CSV_DATE_AND_TIME: string =
    `"${TIMESTAMP.toLocaleDateString()}","${TIMESTAMP.toLocaleTimeString()}"`;

const makeTransaction = (
    overrides: Partial<Transaction> = {},
): Transaction => ({
    id: "transaction-1",
    timestamp: TIMESTAMP,
    type: "send",
    status: "completed",
    from: "sender-address",
    networkId: NETWORK_ID,
    ...overrides,
});

test("CSV export prefixes transaction cells that start with formula markers", () => {
    const transactions: Transaction[] = [
        makeTransaction({
            from: '=sender, "quoted"',
            to: "+recipient",
            amount: "-1",
            gasCost: "@fee",
            deployId: "\tdeploy-id",
            blockHash: "\rblock-hash",
        }),
    ];
    const expectedCsv: string = [
        CSV_HEADER,
        [
            CSV_DATE_AND_TIME,
            '"send"',
            '"completed"',
            `"'=sender, ""quoted"""`,
            `"'+recipient"`,
            `"'-1"`,
            `"'@fee"`,
            `"'\tdeploy-id"`,
            `"'\rblock-hash"`,
            '"test-network"',
        ].join(","),
    ].join("\r\n");

    const csv: string = ExportKeyfileService.exportTransactions(
        transactions,
        ExportFormat.CSV,
    );

    assert.equal(csv, expectedCsv);
});

test("CSV export preserves plain values, embedded line breaks, and empty cells", () => {
    const transactions: Transaction[] = [
        makeTransaction({
            to: 'recipient, with "quotes"\r\nand a second line',
            amount: "123.456",
            gasCost: "0.001",
            deployId: "deploy-id",
            blockHash: "block-hash",
        }),
        makeTransaction({ id: "transaction-2", from: "second-sender" }),
    ];
    const expectedCsv: string = [
        CSV_HEADER,
        [
            CSV_DATE_AND_TIME,
            '"send"',
            '"completed"',
            '"sender-address"',
            '"recipient, with ""quotes""\r\nand a second line"',
            '"123.456"',
            '"0.001"',
            '"deploy-id"',
            '"block-hash"',
            '"test-network"',
        ].join(","),
        `${CSV_DATE_AND_TIME},"send","completed","second-sender",` +
            '"","","","","","test-network"',
    ].join("\r\n");

    const csv: string = ExportKeyfileService.exportTransactions(
        transactions,
        ExportFormat.CSV,
    );

    assert.equal(csv, expectedCsv);
});

test("JSON export preserves transaction values with formula prefixes", () => {
    const transactions: Transaction[] = [
        makeTransaction({ from: "=sender", to: "@recipient", amount: "-1" }),
    ];

    const json: string = ExportKeyfileService.exportTransactions(
        transactions,
        ExportFormat.JSON,
    );

    assert.equal(json, JSON.stringify(transactions, null, 2));
});
