import test, { describe } from "node:test";

import { runPersistedStorageDumpContract } from "./persisted-storage-dump.contract";

// TODO(#208): run the Node contract again once NodeStorage stops using the node-persist write queue
describe(
    "Node persisted storage dump contract",
    { skip: "node-persist write queue hangs the test process, see #208" },
    () =>
        runPersistedStorageDumpContract(test, {
            nodeStorageDir: ".tmp/persisted-storage-dump",
        }),
);
