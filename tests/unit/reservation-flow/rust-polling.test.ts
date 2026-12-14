import test, { TestContext } from "node:test";
import assert from "node:assert/strict";
import ApiClientManager from "@domains/ApiClientManager";
import { ITransactionReservation } from "@domains/Transaction";
import { DEPLOY_PENDING_EXPIRATION_TIME } from "@config/index";
import TransactionReservationsManager from "@services/TransactionReservationsManager";
import { observed, pollingNode } from "../deploy-flow/pollingNode";

const reservation = (ageMs = 0): ITransactionReservation => {
    const created = Date.now() - ageMs;
    return {
        id: "reservation",
        networkId: "test",
        nativeTokenDecimals: 18,
        accountId: "account",
        pendingAmount: "1000",
        expirationTime: created + DEPLOY_PENDING_EXPIRATION_TIME,
        kind: "deploy",
        details: {
            deployId: "id",
            timestamp: new Date(created),
            from: "sender",
        },
    };
};

const setup = (
    t: TestContext,
    validator?: () => unknown,
    observer?: (attempt: number) => unknown,
) => {
    const node = pollingNode(t, validator, observer);
    t.mock.method(
        ApiClientManager.getInstance(),
        "createNetworkContext",
        () => node.context,
    );
    return node;
};

test("a validator failure alone cannot release reserved funds", async (t) => {
    const { advance } = setup(
        t,
        () => ({ state: "Failed" }),
        (attempt) => (attempt === 1 ? {} : observed("Failed")),
    );
    const events: string[] = [];
    const manager = new TransactionReservationsManager([reservation()], {
        watchOptions: { intervalMs: 100 },
        onReleased: (_, verdict) => events.push(verdict.state),
        onFailed: () => events.push("failed"),
        onExpired: () => events.push("expired"),
    });
    await advance(99);
    assert.equal(manager.getAll().length, 1);
    await advance(1);
    assert.equal(manager.getAll().length, 0);
    await advance(DEPLOY_PENDING_EXPIRATION_TIME);
    assert.deepEqual(events, ["Failed"]);
    manager.close();
});
