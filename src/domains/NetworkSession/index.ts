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

    private minPhloPrice: bigint | null = null;
    private maxPhloLimit: bigint | null = null;
    private statusRequest: Promise<void> | null = null;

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

    private async readStatus(): Promise<void> {
        let status: unknown;

        try {
            status = await this.api.getValidatorApiStatus();
        } catch {
            return;
        }

        if (!isRecord(status)) {
            return;
        }

        if (typeof status.shardId === "string" && status.shardId.trim()) {
            const expected = this.configuredShard ?? this.shardId;
            if (expected !== undefined && expected !== status.shardId) {
                throw new Error("Validator shard differs from the selected network");
            }
            this.shardId = status.shardId;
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
    }

    private async loadStatus(): Promise<void> {
        if (!this.statusRequest) {
            this.statusRequest = this.readStatus().finally(() => {
                this.statusRequest = null;
            });
        }

        await this.statusRequest;
    }

    public async getSigningParameters(requestedShard?: string) {
        if (requestedShard !== undefined && !requestedShard.trim()) {
            throw new Error("Shard id must not be empty");
        }
        if (this.minPhloPrice === null ||
            (this.shardId === undefined && requestedShard === undefined && this.configuredShard === undefined)) {
            await this.loadStatus();
        }
        const shardId = requestedShard ?? this.configuredShard ?? this.shardId;
        if (typeof shardId !== "string" || !shardId.trim()) {
            throw new Error("Missing signing shard: configure shardId or check validator status");
        }
        if ((this.shardId !== undefined && this.shardId !== shardId) ||
            (this.configuredShard !== undefined && this.configuredShard !== shardId)) {
            throw new Error("Signing shard differs from the selected network");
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
