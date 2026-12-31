import ApiClientManager from "@domains/ApiClientManager";
import NodeApiAdapter from "@domains/NodeApiAdapter";
import { INetworkRecord } from "@domains/Network";
import NetworkSession from "@domains/NetworkSession";
import { createNodeApiAdapter } from "@fabrics/nodeApiAdapter";

export default class NodeApiProvider {
    private static instance: NodeApiProvider;

    private readonly apiClientManager: ApiClientManager;

    private constructor(apiClientManager: ApiClientManager) {
        this.apiClientManager = apiClientManager;
    }

    public static getInstance(
        apiClientManager?: ApiClientManager,
    ): NodeApiProvider {
        if (!NodeApiProvider.instance) {
            NodeApiProvider.instance = new NodeApiProvider(
                apiClientManager ?? ApiClientManager.getInstance(),
            );
        }

        return NodeApiProvider.instance;
    }

    public getCurrentNetwork(): INetworkRecord {
        return this.apiClientManager.getCurrentNetwork();
    }

    public getApi(): NodeApiAdapter {
        const { config }: INetworkRecord = this.getCurrentNetwork();

        return createNodeApiAdapter(
            config.nodeApiProfile,
            this.apiClientManager.getClients(),
            config.rustCanary,
        );
    }

    public getNetworkSession(): NetworkSession {
        return this.apiClientManager.getNetworkSession();
    }
}
