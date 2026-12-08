export enum NodeApiProfile {
    SCALA = "scala",
    RUST = "rust",
}

export enum NodeApiProfileStability {
    STABLE = "stable",
    EXPERIMENTAL = "experimental",
    LEGACY = "legacy",
}

export const DEFAULT_NODE_API_PROFILE: NodeApiProfile = NodeApiProfile.RUST;

export const NODE_API_PROFILES: NodeApiProfile[] = [
    NodeApiProfile.RUST,
    NodeApiProfile.SCALA,
];

export interface INodeApiProfileDescriptor {
    profile: NodeApiProfile;
    label: string;
    description: string;
    stability: NodeApiProfileStability;
}

export const NODE_API_PROFILE_DESCRIPTORS: Record<
    NodeApiProfile,
    INodeApiProfileDescriptor
> = {
    [NodeApiProfile.RUST]: {
        profile: NodeApiProfile.RUST,
        label: "Rust node",
        description: "Current f1r3node implementation.",
        stability: NodeApiProfileStability.STABLE,
    },
    [NodeApiProfile.SCALA]: {
        profile: NodeApiProfile.SCALA,
        label: "Scala node",
        description: "Legacy f1r3node implementation.",
        stability: NodeApiProfileStability.LEGACY,
    },
};
