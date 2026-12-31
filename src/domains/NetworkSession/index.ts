import { ReadRateLimitError } from "@services/ReadRateLimiter";
import { DEFAULT_PHLO_PRICE } from "@config/index";
import type NodeApiAdapter from "@domains/NodeApiAdapter";
import { isPhloPrice, isRecord, isUint256 } from "@utils/guards";

export interface INodePhloBounds {
    minPhloPrice: bigint;
    maxPhloLimit: bigint | null;
}

export default class NetworkSession {
    private readonly api: NodeApiAdapter;
    private shardId?: string;
    private fallbackShard?: string;
    private hasShardMismatch = false;

    private minPhloPrice: bigint | null = null;
    private maxPhloLimit: bigint | null = null;
    private statusRequest: Promise<boolean> | null = null;

    constructor(api: NodeApiAdapter, private readonly configuredShard?: string) {
        this.api = api;
    }

    public getKnownMinPhloPrice(): bigint {
        return this.minPhloPrice ?? BigInt(DEFAULT_PHLO_PRICE);
    }

    public getKnownPhloBounds(): INodePhloBounds {
        return {
            minPhloPrice: this.getKnownMinPhloPrice(),
            maxPhloLimit: this.maxPhloLimit,
        };
    }

    private async readStatus(): Promise<boolean> {
        let status: unknown;

        try {
            status = await this.api.getValidatorApiStatus();
        } catch (error) {
            if (error instanceof ReadRateLimitError) throw error;
            return false;
        }

        if (!isRecord(status) || Array.isArray(status)) {
            return false;
        }

        if (typeof status.shardId === "string" && status.shardId.trim()) {
            const expected = this.configuredShard ?? this.shardId;
            this.hasShardMismatch =
                expected !== undefined && expected !== status.shardId;
            if (!this.hasShardMismatch) {
                this.shardId = status.shardId;
            }
        }

        if (this.hasShardMismatch) {
            return false;
        }

        if (
            isUint256(status.maxPhloLimit) &&
            BigInt(status.maxPhloLimit) > 0n
        ) {
            this.maxPhloLimit = BigInt(status.maxPhloLimit);
        }

        if (isPhloPrice(status.minPhloPrice)) {
            this.minPhloPrice = BigInt(status.minPhloPrice);
        }

        return true;
    }

    private async loadStatus(): Promise<boolean> {
        if (!this.statusRequest) {
            this.statusRequest = this.readStatus().finally(() => {
                this.statusRequest = null;
            });
        }

        return this.statusRequest;
    }

    public async getSigningParameters(
        requestedShard?: string,
    ): Promise<INodePhloBounds & { shardId: string }> {
        if (requestedShard !== undefined) {
            if (typeof requestedShard !== "string") {
                throw new Error("Signing shard id must be a string");
            }
            if (!requestedShard.trim()) {
                throw new Error("Shard id must not be empty");
            }
        }
        const fallback = requestedShard ?? this.configuredShard;
        let statusRead = false;
        if (
            this.statusRequest ||
            this.minPhloPrice === null ||
            (this.shardId === undefined &&
                (fallback === undefined || fallback !== this.fallbackShard)) ||
            this.hasShardMismatch
        ) {
            statusRead = await this.loadStatus();
        }
        if (this.hasShardMismatch) {
            throw new Error("Validator shard differs from the selected network");
        }
        const shardId = fallback ?? this.shardId;
        if (typeof shardId !== "string" || !shardId.trim()) {
            throw new Error("Missing signing shard: configure shardId or check validator status");
        }
        if (
            (this.shardId !== undefined && this.shardId !== shardId) ||
            (this.configuredShard !== undefined && this.configuredShard !== shardId)
        ) {
            throw new Error("Signing shard differs from the selected network");
        }
        if (statusRead && this.shardId === undefined) {
            this.fallbackShard = shardId;
        }
        return { ...this.getKnownPhloBounds(), shardId };
    }

    public async getPhloBounds(): Promise<INodePhloBounds> {
        if (this.minPhloPrice === null) {
            await this.loadStatus();
        }
        return this.getKnownPhloBounds();
    }

    public async getMinPhloPrice(): Promise<bigint> {
        return (await this.getPhloBounds()).minPhloPrice;
    }

    public async getMaxPhloLimit(): Promise<bigint | null> {
        return (await this.getPhloBounds()).maxPhloLimit;
    }
}
