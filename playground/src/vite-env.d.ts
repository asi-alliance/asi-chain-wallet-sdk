/// <reference types="vite/client" />

interface ImportMetaEnv {
    readonly VITE_DEFAULT_NETWORK?: string;
    readonly VITE_DEVNET_VALIDATOR_URL?: string;
    readonly VITE_DEVNET_READONLY_URL?: string;
    readonly VITE_DEVNET_INDEXER_URL?: string;
    readonly VITE_DEVNET_BRIDGE_BACKEND_URL?: string;
    readonly VITE_DEVNET_EXPLORER_URL?: string;
    readonly VITE_DEVNET_FAUCET_URL?: string;
    readonly VITE_DEVNET_NODE_API_PROFILE?: string;
    readonly VITE_DEVNET_SHARD_ID?: string;
    readonly VITE_DEVNET_NATIVE_TOKEN_DECIMALS?: string;
    readonly VITE_DEV_VALIDATOR_URL?: string;
    readonly VITE_DEV_READONLY_URL?: string;
    readonly VITE_DEV_INDEXER_URL?: string;
    readonly VITE_DEV_BRIDGE_BACKEND_URL?: string;
    readonly VITE_DEV_EXPLORER_URL?: string;
    readonly VITE_DEV_FAUCET_URL?: string;
    readonly VITE_DEV_NODE_API_PROFILE?: string;
    readonly VITE_DEV_SHARD_ID?: string;
    readonly VITE_DEV_NATIVE_TOKEN_DECIMALS?: string;
    readonly VITE_ALEXANDERNET_VALIDATOR_URL?: string;
    readonly VITE_ALEXANDERNET_READONLY_URL?: string;
    readonly VITE_ALEXANDERNET_INDEXER_URL?: string;
    readonly VITE_ALEXANDERNET_BRIDGE_BACKEND_URL?: string;
    readonly VITE_ALEXANDERNET_EXPLORER_URL?: string;
    readonly VITE_ALEXANDERNET_FAUCET_URL?: string;
    readonly VITE_ALEXANDERNET_NODE_API_PROFILE?: string;
    readonly VITE_ALEXANDERNET_SHARD_ID?: string;
    readonly VITE_ALEXANDERNET_NATIVE_TOKEN_DECIMALS?: string;
    readonly VITE_MAINNET_SHARD_ID?: string;
    readonly VITE_MAINNET_NODE_API_PROFILE?: string;
    readonly VITE_MAINNET_BRIDGE_BACKEND_URL?: string;
    readonly VITE_MAINNET_EXPLORER_URL?: string;
    readonly VITE_MAINNET_FAUCET_URL?: string;
    readonly VITE_MAINNET_NATIVE_TOKEN_DECIMALS?: string;
    readonly VITE_TESTNET_VALIDATOR_URL?: string;
    readonly VITE_TESTNET_READONLY_URL?: string;
    readonly VITE_TESTNET_INDEXER_URL?: string;
    readonly VITE_TESTNET_BRIDGE_BACKEND_URL?: string;
    readonly VITE_TESTNET_EXPLORER_URL?: string;
    readonly VITE_TESTNET_FAUCET_URL?: string;
    readonly VITE_TESTNET_NODE_API_PROFILE?: string;
    readonly VITE_TESTNET_SHARD_ID?: string;
    readonly VITE_TESTNET_NATIVE_TOKEN_DECIMALS?: string;
}

interface ImportMeta {
    readonly env: ImportMetaEnv;
}
