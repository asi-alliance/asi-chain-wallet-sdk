import test from "node:test";
import assert from "node:assert/strict";

import { ExportFormat, TRANSACTIONS_CSV_HEADERS } from "@config/index";
import { NetworkId } from "@domains/Network";
import { Transaction } from "@domains/Transaction";
import ExportKeyfileService from "@services/ExportKeyfileService";

const NETWORK_ID: NetworkId = "test-network";

const makeTransaction = (
    overrides: Partial<Transaction> = {},
): Transaction => ({
    id: "transaction-1",
    timestamp: new Date("2026-07-31T12:34:56.000Z"),
    type: "send",
    status: "completed",
    from: "sender-address",
    networkId: NETWORK_ID,
    ...overrides,
});

const dataRows = (csv: string): string[] => csv.split("\r\n").slice(1);

test("transactionsToCsv neutralizes formula prefixes in indexer fields", () => {
    const csv: string = ExportKeyfileService.transactionsToCsv([
        makeTransaction({
            from: '=HYPERLINK("https://example.com","click")',
            to: "+1",
            amount: "-1",
            gasCost: "@cmd",
            deployId: "\t=1+1",
            blockHash: "\r=1+1",
        }),
    ]);
    const [row] = dataRows(csv);

    assert.equal(
        csv.split("\r\n")[0],
        TRANSACTIONS_CSV_HEADERS.map((header: string) => `"${header}"`).join(
            ",",
        ),
    );
    assert.ok(
        row.includes(`"'=HYPERLINK(""https://example.com"",""click"")"`),
        "quoted formula in From must be guarded and keep its escaping",
    );
    assert.ok(row.includes(`"'+1"`), "plus-prefixed cell must be guarded");
    assert.ok(row.includes(`"'-1"`), "minus-prefixed cell must be guarded");
    assert.ok(row.includes(`"'@cmd"`), "@ prefix must be guarded");
    assert.ok(row.includes(`"'\t=1+1"`), "leading tab must be guarded");
    assert.ok(row.includes(`"'\r=1+1"`), "leading CR must be guarded");
});

test("transactionsToCsv preserves normal values and CSV escaping", () => {
    const csv: string = ExportKeyfileService.transactionsToCsv([
        makeTransaction({
            to: 'recipient, with "quotes"',
            amount: "123.456",
            gasCost: "0.001",
            deployId: "deploy-id",
            blockHash: "block-hash",
        }),
    ]);
    const [row] = dataRows(csv);

    assert.ok(row.includes(`"recipient, with ""quotes"""`));
    assert.ok(row.includes(`"123.456"`));
    assert.ok(row.includes(`"0.001"`));
    assert.ok(row.includes(`"deploy-id"`));
    assert.ok(row.includes(`"block-hash"`));
    assert.ok(!row.includes(`"'`), "safe cells must not gain a text guard");
});

test("JSON export leaves indexer values unchanged", () => {
    const transaction: Transaction = makeTransaction({
        from: "=1+1",
        to: "@cmd",
    });
    const transactions: Transaction[] = [transaction];
    const json: string = ExportKeyfileService.exportTransactions(
        transactions,
        ExportFormat.JSON,
    );

    assert.equal(json, JSON.stringify(transactions, null, 2));
    assert.ok(json.includes('"from": "=1+1"'));
    assert.ok(json.includes('"to": "@cmd"'));
    assert.ok(!json.includes("'=1+1"));
    assert.ok(!json.includes("'@cmd"));
});
