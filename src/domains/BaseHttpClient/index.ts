import axios, { AxiosInstance, AxiosRequestConfig, AxiosResponse } from "axios";
import HttpResponseParser from "@services/HttpResponseParser";
import ReadRateLimiter, { IReadOptions } from "@services/ReadRateLimiter";

export type TAxiosClientConfig = {
    baseUrl: string;
    axiosConfig?: AxiosRequestConfig;
    readRateLimiter?: ReadRateLimiter;
};

export default abstract class BaseHttpClient {
    protected readonly client: AxiosInstance;

    private readonly readRateLimiter?: ReadRateLimiter;

    constructor(config: TAxiosClientConfig) {
        this.readRateLimiter = config.readRateLimiter;
        this.client = axios.create({
            baseURL: config.baseUrl,
            ...config.axiosConfig,
            transformResponse: [
                HttpResponseParser.parseWithBigIntegersAsStrings,
            ],
        });
    }

    protected async get<T>(
        url: string,
        config?: AxiosRequestConfig,
        options: IReadOptions = {},
    ): Promise<T> {
        const response = await this.request(
            url,
            () => this.client.get<T>(url, config),
            options,
            config,
        );

        return response.data;
    }

    protected async post<T>(
        url: string,
        data?: unknown,
        config?: AxiosRequestConfig,
    ): Promise<T> {
        const response = await this.request(
            url,
            () => this.client.post<T>(url, data, config),
            undefined,
            config,
        );

        return response.data;
    }

    protected async postRead<T>(
        url: string,
        body: unknown,
        options: IReadOptions = {},
        config?: AxiosRequestConfig,
    ): Promise<T> {
        const response = await this.request(
            url,
            () => this.client.post<T>(url, body, config),
            options,
            config,
        );

        return response.data;
    }

    private request<T>(
        path: string,
        send: () => Promise<AxiosResponse<T>>,
        read: IReadOptions | undefined,
        config?: AxiosRequestConfig,
    ): Promise<AxiosResponse<T>> {
        if (!this.readRateLimiter) return send();

        const uri = this.client.getUri({ ...config, url: path });
        let url: URL;
        try {
            url = new URL(uri, globalThis.document?.baseURI ?? globalThis.location?.href);
        } catch {
            return send();
        }
        return read
            ? this.readRateLimiter.runRead(url, send, read)
            : this.readRateLimiter.runWrite(url, send);
    }
}
