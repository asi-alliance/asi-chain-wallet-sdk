import { NetworkName, TNetworksConfig } from "asi-wallet-sdk";
import { toNativeTokenDecimals, toNodeApiProfile } from "./validators";

const env = import.meta.env;

export const NETWORKS_CONFIG: TNetworksConfig = {
    DevNet: {
        ValidatorURL: env.VITE_DEVNET_VALIDATOR_URL ?? "",
        ReadOnlyURL: env.VITE_DEVNET_READONLY_URL ?? "",
        IndexerURL: env.VITE_DEVNET_INDEXER_URL ?? "",
        BridgeBackendURL: env.VITE_DEVNET_BRIDGE_BACKEND_URL || undefined,
        ExplorerURL: env.VITE_DEVNET_EXPLORER_URL || undefined,
        FaucetURL: env.VITE_DEVNET_FAUCET_URL || undefined,
        nodeApiProfile: toNodeApiProfile(env.VITE_DEVNET_NODE_API_PROFILE),
        shardId: env.VITE_DEVNET_SHARD_ID?.trim() || undefined,
        nativeTokenDecimals: toNativeTokenDecimals(
            env.VITE_DEVNET_NATIVE_TOKEN_DECIMALS,
        ),
    },
    Dev: {
        ValidatorURL: env.VITE_DEV_VALIDATOR_URL ?? "",
        ReadOnlyURL: env.VITE_DEV_READONLY_URL ?? "",
        IndexerURL: env.VITE_DEV_INDEXER_URL ?? "",
        BridgeBackendURL: env.VITE_DEV_BRIDGE_BACKEND_URL || undefined,
        ExplorerURL: env.VITE_DEV_EXPLORER_URL || undefined,
        FaucetURL: env.VITE_DEV_FAUCET_URL || undefined,
        nodeApiProfile: toNodeApiProfile(env.VITE_DEV_NODE_API_PROFILE),
        shardId: env.VITE_DEV_SHARD_ID?.trim() || undefined,
        nativeTokenDecimals: toNativeTokenDecimals(
            env.VITE_DEV_NATIVE_TOKEN_DECIMALS,
        ),
    },
    AlexanderNet: {
        ValidatorURL: env.VITE_ALEXANDERNET_VALIDATOR_URL ?? "",
        ReadOnlyURL: env.VITE_ALEXANDERNET_READONLY_URL ?? "",
        IndexerURL: env.VITE_ALEXANDERNET_INDEXER_URL ?? "",
        BridgeBackendURL: env.VITE_ALEXANDERNET_BRIDGE_BACKEND_URL || undefined,
        ExplorerURL: env.VITE_ALEXANDERNET_EXPLORER_URL || undefined,
        FaucetURL: env.VITE_ALEXANDERNET_FAUCET_URL || undefined,
        nodeApiProfile: toNodeApiProfile(
            env.VITE_ALEXANDERNET_NODE_API_PROFILE,
        ),
        shardId: env.VITE_ALEXANDERNET_SHARD_ID?.trim() || undefined,
        nativeTokenDecimals: toNativeTokenDecimals(
            env.VITE_ALEXANDERNET_NATIVE_TOKEN_DECIMALS,
        ),
    },
    MainNet: {
        ValidatorURL: "",
        ReadOnlyURL: "",
        IndexerURL: "",
        BridgeBackendURL: env.VITE_MAINNET_BRIDGE_BACKEND_URL || undefined,
        ExplorerURL: env.VITE_MAINNET_EXPLORER_URL || undefined,
        FaucetURL: env.VITE_MAINNET_FAUCET_URL || undefined,
        nodeApiProfile: toNodeApiProfile(env.VITE_MAINNET_NODE_API_PROFILE),
        shardId: env.VITE_MAINNET_SHARD_ID?.trim() || undefined,
        nativeTokenDecimals: toNativeTokenDecimals(
            env.VITE_MAINNET_NATIVE_TOKEN_DECIMALS,
        ),
    },
    TestNet: {
        ValidatorURL: env.VITE_TESTNET_VALIDATOR_URL ?? "",
        ReadOnlyURL: env.VITE_TESTNET_READONLY_URL ?? "",
        IndexerURL: env.VITE_TESTNET_INDEXER_URL ?? "",
        BridgeBackendURL: env.VITE_TESTNET_BRIDGE_BACKEND_URL || undefined,
        ExplorerURL: env.VITE_TESTNET_EXPLORER_URL || undefined,
        FaucetURL: env.VITE_TESTNET_FAUCET_URL || undefined,
        nodeApiProfile: toNodeApiProfile(env.VITE_TESTNET_NODE_API_PROFILE),
        shardId: env.VITE_TESTNET_SHARD_ID?.trim() || undefined,
        nativeTokenDecimals: toNativeTokenDecimals(
            env.VITE_TESTNET_NATIVE_TOKEN_DECIMALS,
        ),
    },
};

export const DEFAULT_NETWORK: NetworkName =
    (env.VITE_DEFAULT_NETWORK as NetworkName) ?? "DevNet";
