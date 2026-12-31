import type { IReadOptions } from "@services/ReadRateLimiter";
import BaseHttpClient from "@domains/BaseHttpClient";
import HttpResponseParser from "@services/HttpResponseParser";
import { buildUrl } from "@utils/index";

export interface IBalanceResponse {
    balance: number | string;
}

export interface IBlockDto {
    blockInfo: string;
    blockNumber: number;
}

export type TBlocksView = "summary" | "full";

export interface IGetBlocksParams {
    start?: number;
    end?: number;
    depth?: number;
    view?: TBlocksView;
}

const BLOCKS_PATH: string = "api/blocks";

export default class ObserverClient extends BaseHttpClient {
    public getDeploy(deployHash: string, signal?: AbortSignal, options?: IReadOptions) {
        return this.get(
            `/api/deploy/${deployHash}`,
            { signal },
            options,
        );
    }

    public getDeployFinalization(deployHash: string, signal?: AbortSignal, options?: IReadOptions) {
        return this.get<{ state: string; latest_block_hash?: string }>(
            `/api/deploy-finalization-status/${encodeURIComponent(deployHash)}`,
            { signal },
            options,
        );
    }

    public getDeployExecution(deployHash: string, signal?: AbortSignal, options?: IReadOptions) {
        return this.get<{
            deployId: string;
            status: string;
            blockHash?: string;
            receipt?: { outcome: string };
        }>(
            `/api/deploy/offered/${encodeURIComponent(deployHash)}/receipt`,
            { signal },
            options,
        );
    }

    public getBlock(blockHash: string): Promise<IBlockDto> {
        return this.get(`/api/block/${blockHash}`);
    }

    // TODO(next-major): type the response for both node API profiles; the
    // Rust node returns the block number in blockInfo.blockNumber.
    public getBlocks(params: IGetBlocksParams = {}): Promise<IBlockDto[]> {
        const { start, end, depth, view } = params;

        const path: string = buildUrl(BLOCKS_PATH, {
            path: {
                start,
                end,
                view,
            },
            pathSegments: [depth],
        });

        return this.get(path, view ? { params: { view } } : undefined);
    }

    public submitExploratoryDeploy(
        body: unknown,
        options?: IReadOptions,
    ): Promise<any> {
        return this.postRead("/api/explore-deploy", body, options, {
            transformResponse: [
                HttpResponseParser.parseExploratoryDeployResponse,
            ],
        });
    }

    public getDataAtNameByBlockHash(body: unknown, options?: IReadOptions): Promise<unknown> {
        return this.postRead("/api/data-at-name-by-block-hash", body, options);
    }
}
