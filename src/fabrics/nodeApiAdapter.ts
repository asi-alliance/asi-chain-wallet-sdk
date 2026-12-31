import NodeApiAdapter from "@domains/NodeApiAdapter";
import RustNodeApiAdapter from "@domains/NodeApiAdapter/Rust";
import CanaryNodeApiAdapter from "@domains/NodeApiAdapter/Rust/Canary";
import ScalaNodeApiAdapter from "@domains/NodeApiAdapter/Scala";
import type { IApiClients } from "@domains/ApiClientManager";
import { NodeApiProfile } from "@domains/NodeApiProfile";

export const createNodeApiAdapter = (
    profile: NodeApiProfile,
    clients: IApiClients,
    rustCanary = false,
): NodeApiAdapter => {
    switch (profile) {
        case NodeApiProfile.SCALA:
            return new ScalaNodeApiAdapter(clients);

        case NodeApiProfile.RUST:
            return rustCanary
                ? new CanaryNodeApiAdapter(clients)
                : new RustNodeApiAdapter(clients);
    }
};
