import test from "node:test";
import assert from "node:assert/strict";

import {
    DEFAULT_NODE_API_PROFILE,
    NODE_API_PROFILE_DESCRIPTORS,
    NODE_API_PROFILES,
    NodeApiProfile,
    NodeApiProfileStability,
} from "@domains/NodeApiProfile";

test("Rust is the default node API profile", () => {
    assert.equal(DEFAULT_NODE_API_PROFILE, NodeApiProfile.RUST);
    assert.deepEqual(NODE_API_PROFILES, [
        NodeApiProfile.RUST,
        NodeApiProfile.SCALA,
    ]);
});

test("Rust is stable and Scala is the legacy profile", () => {
    assert.equal(
        NODE_API_PROFILE_DESCRIPTORS[NodeApiProfile.RUST].stability,
        NodeApiProfileStability.STABLE,
    );
    assert.equal(
        NODE_API_PROFILE_DESCRIPTORS[NodeApiProfile.SCALA].stability,
        NodeApiProfileStability.LEGACY,
    );
});
