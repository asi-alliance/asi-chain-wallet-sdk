import { NodeApiProfile } from "@domains/NodeApiProfile";
import type { IApiClients } from "@domains/ApiClientManager";
import type NodeApiAdapter from "@domains/NodeApiAdapter";

export type NetworkId = string;

export type NetworkName = string;

export interface INetworkEndpoints {
    ValidatorURL: string;
    ReadOnlyURL: string;
    IndexerURL: string;
}

export interface INetworkServiceUrls {
    BridgeBackendURL?: string | undefined;
    ExplorerURL?: string | undefined;
    FaucetURL?: string | undefined;
}

export interface INetworkConfig extends INetworkEndpoints, INetworkServiceUrls {
    nodeApiProfile: NodeApiProfile;
    /** Use the Protocol 7 canary native wallet and execution receipts. */
    rustCanary?: boolean;
    /** Optional expected signing shard. Defaults to the validator's advertised shard. */
    shardId?: string;
    // TODO(next-major): make nativeTokenDecimals required like nodeApiProfile
    // and migrate stored custom networks that were saved without it.
    nativeTokenDecimals?: number;
}

export interface IResolvedNetworkConfig extends INetworkConfig {
    nativeTokenDecimals: number;
}

export type TNetworksConfig = Record<NetworkName, INetworkConfig>;

export interface INetworkRecord {
    id: NetworkId;
    name: NetworkName;
    config: IResolvedNetworkConfig;
    isDefault: boolean;
}

// TODO(next-major): remove together with the optional nativeTokenDecimals
// in INetworkConfig and accept INetworkRecord again.
export interface INetworkRecordInput extends Omit<INetworkRecord, "config"> {
    config: INetworkConfig;
}

export interface IPersistedNetworkRecord {
    id: NetworkId;
    name: NetworkName;
    config: INetworkConfig;
}

export interface INetworkUpdate {
    name?: NetworkName;
    config?: Partial<INetworkConfig>;
}

export interface INetworksState {
    networks: INetworkRecord[];
    selectedNetwork: INetworkRecord;
}

export type TNetworkBusyListener = (
    networkId: NetworkId,
    isBusy: boolean,
) => void;

export interface INetworkContext {
    networkId: NetworkId;
    name: NetworkName;
    config: IResolvedNetworkConfig;
    clients: IApiClients;
    api: NodeApiAdapter;
}

// TODO(next-major): remove together with the optional nativeTokenDecimals
// in INetworkConfig and accept INetworkContext again.
export interface INetworkContextInput extends Omit<INetworkContext, "config"> {
    config: INetworkConfig;
}

const NETWORK_URL_FIELD_MAP: Record<keyof INetworkEndpoints, true> = {
    ValidatorURL: true,
    ReadOnlyURL: true,
    IndexerURL: true,
};

export const NETWORK_URL_FIELDS: (keyof INetworkEndpoints)[] = Object.keys(
    NETWORK_URL_FIELD_MAP,
) as (keyof INetworkEndpoints)[];

const NETWORK_SERVICE_URL_FIELD_MAP: Record<keyof INetworkServiceUrls, true> = {
    BridgeBackendURL: true,
    ExplorerURL: true,
    FaucetURL: true,
};

export const NETWORK_SERVICE_URL_FIELDS: (keyof INetworkServiceUrls)[] =
    Object.keys(NETWORK_SERVICE_URL_FIELD_MAP) as (keyof INetworkServiceUrls)[];

export const NETWORK_CONNECTION_FIELDS: (keyof INetworkConfig)[] = [
    ...NETWORK_URL_FIELDS,
    "nodeApiProfile",
    "rustCanary",
];

export const NETWORK_CONFIG_FIELDS: (keyof INetworkConfig)[] = [
    ...NETWORK_CONNECTION_FIELDS,
    "shardId",
    "nativeTokenDecimals",
    ...NETWORK_SERVICE_URL_FIELDS,
];
