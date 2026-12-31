import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import nodePersist from "node-persist";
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

test("NodeStorage reads existing files and hides coordination files from getKeys", async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "node-persistence-"));

    t.after(() => fs.rm(dir, { recursive: true, force: true }));

    const legacy = nodePersist.create({
        dir,
        writeQueue: false,
        expiredInterval: 0,
    });

    await legacy.init();
    await legacy.setItem("__tables__", ["users"]);
    await legacy.setItem("table:users", {
        first: { id: "first", createdAt: 0, updatedAt: 0 },
    });

    const storage: NodeStorage = new NodeStorage(dir);

    await storage.insert("users", { id: "second" });

    assert.deepEqual(await storage.getById("users", "first"), {
        id: "first",
        createdAt: 0,
        updatedAt: 0,
    });
    assert.ok(await storage.getById("users", "second"));
    assert.deepEqual(
        (await storage.getKeys()).sort(),
        ["__tables__", "table:users"],
    );
});
