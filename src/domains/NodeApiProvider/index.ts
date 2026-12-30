import ApiClientManager from "@domains/ApiClientManager";
import NodeApiAdapter from "@domains/NodeApiAdapter";
import RustNodeApiAdapter from "@domains/NodeApiAdapter/Rust";
import { INetworkRecord } from "@domains/Network";
import NetworkSession from "@domains/NetworkSession";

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
        return new RustNodeApiAdapter(this.apiClientManager.getClients());
    }

    public getNetworkSession(): NetworkSession {
        return this.apiClientManager.getNetworkSession();
    }
}
