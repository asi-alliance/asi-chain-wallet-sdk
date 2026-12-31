import { TestContext } from "node:test";
import { AxiosAdapter } from "axios";
import { INetworkContext } from "@domains/Network";
import { NodeApiProfile } from "@domains/NodeApiProfile";
import ValidatorClient from "@domains/ValidatorClient";
import ObserverClient from "@domains/ObserverClient";
import IndexerClient from "@domains/IndexerClient";
import { createNodeApiAdapter } from "@fabrics/nodeApiAdapter";

type Source = "validator" | "observer";
type Answer = (attempt: number) => unknown;

export const flush = () =>
    new Promise<void>((resolve) => setImmediate(resolve));

export const observed = (finalizationState: string) => ({
    blockHash: "b1",
    finalizationState,
});

export const pollingNode = (
    t: TestContext,
    validator: Answer = () => ({ state: "Pending" }),
    observer: Answer = () => ({}),
    profile = NodeApiProfile.RUST,
) => {
    const now = Date.now();
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now });
    const calls: Record<Source, number[]> = { validator: [], observer: [] };
    const adapter =
        (source: Source, answer: Answer): AxiosAdapter =>
        async (config) => {
            const attempt = calls[source].push(Date.now() - now);
            const data = await answer(attempt);
            return { config, data, status: 200, statusText: "OK", headers: {} };
        };

    const config = {
        ValidatorURL: "http://validator.test",
        ReadOnlyURL: "http://observer.test",
        IndexerURL: "http://indexer.test",
        nodeApiProfile: profile,
        nativeTokenDecimals: 18,
    };
    const clients = {
        validator: new ValidatorClient({
            baseUrl: config.ValidatorURL,
            axiosConfig: { adapter: adapter("validator", validator) },
        }),
        observer: new ObserverClient({
            baseUrl: config.ReadOnlyURL,
            axiosConfig: { adapter: adapter("observer", observer) },
        }),
        indexer: new IndexerClient({ baseUrl: config.IndexerURL }),
    };
    const context: INetworkContext = {
        networkId: "test",
        name: "Test",
        config,
        clients,
        api: createNodeApiAdapter(profile, clients),
    };
    const advance = async (ms: number) => {
        await flush();
        t.mock.timers.tick(ms);
        await flush();
    };

    return { context, calls, advance };
};
