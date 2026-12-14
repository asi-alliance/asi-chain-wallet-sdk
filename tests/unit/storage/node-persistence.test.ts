import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import NodeStorage from "@domains/NodeStorage";

test("NodeStorage persists data between instances", async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "node-persistence-"));

    t.after(() => fs.rm(dir, { recursive: true, force: true }));

    const storage1 = new NodeStorage(dir);

    await storage1.createTable("users", "id");

    await storage1.insert("users", {
        id: "1",
        name: "Ivan",
    });

    await storage1.close();

    const storage2 = new NodeStorage(dir);

    const record = await storage2.getById("users", "1");

    assert.equal(record?.name, "Ivan");
});
