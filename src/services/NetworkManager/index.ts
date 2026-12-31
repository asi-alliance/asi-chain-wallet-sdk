import type { ReadRateLimitKey } from "@services/ReadRateLimiter";
import ApiClientManager from "@domains/ApiClientManager";
import StorageManager from "@services/StorageManager";
import {
    createNetworkRecord,
    createUpdatedNetworkRecord,
} from "@fabrics/network";
import {
    EnsureNetworkIsIdle,
    SerializeNetworkWrite,
} from "@utils/decorators/networkManager";
import {
    INetworkConfig,
    INetworkRecord,
    INetworkUpdate,
    IPersistedNetworkRecord,
    NetworkId,
    NetworkName,
    TNetworksConfig,
} from "@domains/Network";

class NetworkManager {
    public static async initialize(
        networksConfig: TNetworksConfig,
        defaultNetwork?: NetworkName,
        readRateLimitKey?: ReadRateLimitKey,
    ): Promise<void> {
        const customNetworks: IPersistedNetworkRecord[] =
            await StorageManager.getCustomNetworks();

        ApiClientManager.getInstance().initialize(
            networksConfig,
            customNetworks,
            defaultNetwork,
            readRateLimitKey,
        );
    }

    @SerializeNetworkWrite
    public static async addNetwork(
        name: NetworkName,
        config: INetworkConfig,
    ): Promise<INetworkRecord> {
        const apiClientManager: ApiClientManager =
            ApiClientManager.getInstance();

        const record: INetworkRecord = createNetworkRecord({
            name,
            config,
            networks: apiClientManager.getNetworks(),
        });

        await StorageManager.saveCustomNetwork(record);

        apiClientManager.applyNetwork(record);

        return record;
    }

    @EnsureNetworkIsIdle
    @SerializeNetworkWrite
    public static async updateNetwork(
        id: NetworkId,
        update: INetworkUpdate,
    ): Promise<void> {
        const apiClientManager: ApiClientManager =
            ApiClientManager.getInstance();

        const record: INetworkRecord = createUpdatedNetworkRecord({
            record: apiClientManager.getNetwork(id),
            update,
            networks: apiClientManager.getNetworks(),
        });

        await StorageManager.updateCustomNetwork(record);

        apiClientManager.applyNetwork(record);
    }

    @EnsureNetworkIsIdle
    @SerializeNetworkWrite
    public static async removeNetwork(id: NetworkId): Promise<INetworkRecord> {
        await StorageManager.deleteCustomNetwork(id);

        return ApiClientManager.getInstance().removeNetworkWithResult(id);
    }
}

export default NetworkManager;
