import { watchRustDeploy } from "@services/DeployMonitorRegistry";
import DeployStatusPoller, {
    IDeployWatchCallbacks,
    IDeployWatchHandle,
    IDeployWatchOptions,
} from "@services/DeployStatusPoller";
import RustNodeApiAdapter from "@domains/NodeApiAdapter/Rust";
import ReadRateLimiter, { ReadRateLimitKey } from "@services/ReadRateLimiter";
import IndexerClient from "@domains/IndexerClient";
import ObserverClient from "@domains/ObserverClient";
import ValidatorClient from "@domains/ValidatorClient";
import NetworkConfigProvider from "@domains/NetworkConfigProvider";
import NetworkBusyRegistry from "@domains/NetworkBusyRegistry";
import NetworkSession from "@domains/NetworkSession";
import {
    INetworkConfig,
    INetworkContext,
    INetworkRecord,
    INetworkRecordInput,
    INetworksState,
    INetworkUpdate,
    IPersistedNetworkRecord,
    NetworkId,
    NetworkName,
    TNetworkBusyListener,
    TNetworksConfig,
} from "@domains/Network";
import {
    EnsureApiClientManagerConfigured,
    EnsureApiClientManagerInitialized,
    EnsureCurrentNetworkNotBusy,
    EnsureNetworkNotReconfiguring,
    EnsureTargetNetworkNotBusy,
} from "@utils/decorators/apiClientManager";
import { createApiClients } from "@fabrics/apiClients";
import { createNodeApiAdapter } from "@fabrics/nodeApiAdapter";

export interface IApiClients {
    validator: ValidatorClient;
    observer: ObserverClient;
    indexer: IndexerClient;
}

export interface INetworkOperationOptions {
    onBusyChanged?: TNetworkBusyListener;
    networkId?: NetworkId;
}

export default class ApiClientManager {
    private static instance: ApiClientManager;

    private readonly networkConfigProvider: NetworkConfigProvider;
    private readonly networkBusyRegistry: NetworkBusyRegistry;

    private validatorClient: ValidatorClient | null = null;
    private observerClient: ObserverClient | null = null;
    private indexerClient: IndexerClient | null = null;

    private networkSession: NetworkSession | null = null;

    private currentNetworkId: NetworkId | null = null;

    private rateLimiter = new ReadRateLimiter();

    public watchDeploy(
        context: INetworkContext,
        deployId: string,
        callbacks?: IDeployWatchCallbacks,
        options?: IDeployWatchOptions,
        reservationExpiresAtMs?: number,
    ): IDeployWatchHandle {
        if (context.api instanceof RustNodeApiAdapter) {
            return watchRustDeploy(context, deployId, callbacks, options, { reservationExpiresAtMs });
        }

        return new DeployStatusPoller(context).watch(deployId, callbacks, options);
    }

    public get readRateLimiter(): ReadRateLimiter {
        return this.rateLimiter;
    }

    private isInitialized: boolean = false;

    private constructor() {
        this.networkConfigProvider = new NetworkConfigProvider();
        this.networkBusyRegistry = new NetworkBusyRegistry();
    }

    public static getInstance(): ApiClientManager {
        if (!ApiClientManager.instance) {
            ApiClientManager.instance = new ApiClientManager();
        }

        return ApiClientManager.instance;
    }

    public initialize(
        networksConfig: TNetworksConfig,
        customNetworks: IPersistedNetworkRecord[] = [],
        networkName?: NetworkName,
        readRateLimitKey?: ReadRateLimitKey,
    ): void {
        if (this.isInitialized) {
            return;
        }

        this.networkConfigProvider.initialize(networksConfig);
        this.networkConfigProvider.restoreCustomNetworks(customNetworks);

        const records: INetworkRecord[] = this.networkConfigProvider.getAll();
        const defaultRecord: INetworkRecord =
            (networkName
                ? records.find((record) => record.name === networkName)
                : records[0]) ?? records[0];

        this.rateLimiter = this.rateLimiter.forNextClient(readRateLimitKey);
        this.switchNetwork(defaultRecord.id);

        this.isInitialized = true;
    }

    @EnsureApiClientManagerConfigured
    @EnsureCurrentNetworkNotBusy
    public switchNetwork(networkId: NetworkId): void {
        const { config } = this.networkConfigProvider.get(networkId);

        const { validator, observer, indexer }: IApiClients =
            createApiClients(config, this.readRateLimiter);

        this.validatorClient = validator;
        this.observerClient = observer;
        this.indexerClient = indexer;

        this.networkSession = new NetworkSession(
            createNodeApiAdapter(config.nodeApiProfile, {
                validator,
                observer,
                indexer,
            }, config.rustCanary),
            config.shardId,
        );

        this.currentNetworkId = networkId;
    }

    @EnsureApiClientManagerInitialized
    public getValidatorClient(): ValidatorClient {
        return this.validatorClient!;
    }

    @EnsureApiClientManagerInitialized
    public getObserverClient(): ObserverClient {
        return this.observerClient!;
    }

    @EnsureApiClientManagerInitialized
    public getIndexerClient(): IndexerClient {
        return this.indexerClient!;
    }

    @EnsureApiClientManagerInitialized
    public getNetworkSession(): NetworkSession {
        return this.networkSession!;
    }

    @EnsureApiClientManagerInitialized
    public getClients(): IApiClients {
        return {
            validator: this.validatorClient!,
            observer: this.observerClient!,
            indexer: this.indexerClient!,
        };
    }

    @EnsureApiClientManagerInitialized
    public getCurrentNetworkId(): NetworkId {
        return this.currentNetworkId!;
    }

    @EnsureApiClientManagerInitialized
    public getCurrentNetwork(): INetworkRecord {
        return this.networkConfigProvider.get(this.currentNetworkId!);
    }

    @EnsureApiClientManagerInitialized
    @EnsureApiClientManagerConfigured
    public getNetworkIds(): NetworkId[] {
        return this.networkConfigProvider.getIds();
    }

    @EnsureApiClientManagerInitialized
    public getNetworks(): INetworkRecord[] {
        return this.networkConfigProvider.getAll();
    }

    @EnsureApiClientManagerInitialized
    public getNetwork(id: NetworkId): INetworkRecord {
        return this.networkConfigProvider.get(id);
    }

    public isNetworkBusy(networkId: NetworkId): boolean {
        return this.networkBusyRegistry.isBusy(networkId);
    }

    @EnsureApiClientManagerInitialized
    @EnsureNetworkNotReconfiguring
    public async runNetworkOperation<TResult>(
        operation: () => Promise<TResult>,
        { onBusyChanged, networkId }: INetworkOperationOptions = {},
    ): Promise<TResult> {
        const targetNetworkId: NetworkId =
            networkId ?? this.getCurrentNetworkId();

        this.networkBusyRegistry.acquire(targetNetworkId);

        try {
            onBusyChanged?.(targetNetworkId, true);

            return await operation();
        } finally {
            this.networkBusyRegistry.release(targetNetworkId);
            onBusyChanged?.(
                targetNetworkId,
                this.isNetworkBusy(targetNetworkId),
            );
        }
    }

    @EnsureApiClientManagerInitialized
    public createNetworkContext(networkId?: NetworkId): INetworkContext {
        const { id, name, config }: INetworkRecord =
            this.networkConfigProvider.get(networkId ?? this.currentNetworkId!);

        const clients: IApiClients = createApiClients(config, this.readRateLimiter);

        return {
            networkId: id,
            name,
            config,
            clients,
            api: createNodeApiAdapter(config.nodeApiProfile, clients, config.rustCanary),
        };
    }

    @EnsureApiClientManagerInitialized
    public getNetworksState(): INetworksState {
        return {
            networks: this.networkConfigProvider.getAll(),
            selectedNetwork: this.networkConfigProvider.get(
                this.currentNetworkId!,
            ),
        };
    }

    @EnsureApiClientManagerInitialized
    public applyNetwork(record: INetworkRecordInput): void {
        this.networkConfigProvider.set(record);

        if (this.currentNetworkId === record.id) {
            this.switchNetwork(record.id);
        }
    }

    @EnsureApiClientManagerInitialized
    public addNetwork(
        name: NetworkName,
        config: INetworkConfig,
    ): INetworkRecord {
        return this.networkConfigProvider.add(name, config);
    }

    @EnsureApiClientManagerInitialized
    @EnsureTargetNetworkNotBusy
    public updateNetwork(id: NetworkId, update: INetworkUpdate): void {
        this.networkConfigProvider.update(id, update);

        if (this.currentNetworkId === id) {
            this.switchNetwork(id);
        }
    }

    // TODO(next-major): Remove this wrapper and rename removeNetworkWithResult to removeNetwork.
    /** @deprecated Use {@link ApiClientManager.removeNetworkWithResult} instead. */
    public removeNetwork(id: NetworkId): void {
        this.removeNetworkWithResult(id);
    }

    @EnsureApiClientManagerInitialized
    @EnsureTargetNetworkNotBusy
    public removeNetworkWithResult(id: NetworkId): INetworkRecord {
        const removed: INetworkRecord = this.networkConfigProvider.remove(id);

        if (this.currentNetworkId === id) {
            const firstNetworkId: NetworkId =
                this.networkConfigProvider.getIds()[0];

            this.switchNetwork(firstNetworkId);
        }

        return removed;
    }

    public isReady(): boolean {
        return this.isInitialized;
    }

    public close(): void {
        this.validatorClient = null;
        this.observerClient = null;
        this.indexerClient = null;

        this.networkSession = null;

        this.currentNetworkId = null;

        this.networkBusyRegistry.clear();

        this.isInitialized = false;
    }
}
