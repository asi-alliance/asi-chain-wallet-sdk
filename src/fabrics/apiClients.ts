import ReadRateLimiter from "@services/ReadRateLimiter";
import IndexerClient from "@domains/IndexerClient";
import ObserverClient from "@domains/ObserverClient";
import ValidatorClient from "@domains/ValidatorClient";
import type { IApiClients } from "@domains/ApiClientManager";
import { INetworkConfig } from "@domains/Network";
import { DEFAULT_REQUEST_TIMEOUT } from "@config/index";
import { AxiosRequestConfig } from "axios";

const API_AXIOS_CONFIG: AxiosRequestConfig = {
    headers: { "Content-Type": "application/json" },
    timeout: DEFAULT_REQUEST_TIMEOUT,
};

export const createApiClients = (
    config: INetworkConfig,
    readRateLimiter?: ReadRateLimiter,
): IApiClients => {
    return {
        validator: new ValidatorClient({
            baseUrl: config.ValidatorURL,
            axiosConfig: API_AXIOS_CONFIG,
            readRateLimiter,
        }),

        observer: new ObserverClient({
            baseUrl: config.ReadOnlyURL,
            axiosConfig: API_AXIOS_CONFIG,
            readRateLimiter,
        }),

        indexer: new IndexerClient({
            baseUrl: config.IndexerURL,
            axiosConfig: API_AXIOS_CONFIG,
        }),
    };
};
