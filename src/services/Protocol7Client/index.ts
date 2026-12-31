import type Client from "@domains/Client";
import { NodeApiProfile } from "@domains/NodeApiProfile";
import { MAX_UINT256 } from "@utils/constants";
import { validateAddress } from "@utils/validators";
import {
    baseUrl, blockInfo, deployId, expression, finalized, hash, MAX_U64,
    record, request, uint,
} from "./wire";

export interface Protocol7Config {
    observerUrl: string;
    validatorUrl: string;
    networkId: string;
    shardId: string;
    genesisHash: string;
    phloPrice?: bigint;
    phloLimit?: number;
}

export interface Protocol7Transfer {
    walletId: string;
    accountId: string;
    to: string;
    /** Native ASI in atomic units (10^-18 ASI). */
    amount: bigint;
    /** Persist the ID before broadcast. Reject to cancel the submission. */
    onSigned: (deployId: string) => void | Promise<void>;
}

export interface Protocol7Result {
    deployId: string;
    status: "pending" | "confirmed" | "failed" | "unknown";
    detail?: string;
    orderingHash?: string;
    finalizedHash?: string;
}

function checkAddress(address: string): void {
    if (typeof address !== "string" || !validateAddress(address).isValid) {
        throw new Error("Invalid native ASI address");
    }
}

function transferTerm(to: string, amount: bigint): string {
    checkAddress(to);
    if (typeof amount !== "bigint" || amount < 1n || amount > MAX_UINT256) {
        throw new Error("Expected a positive uint256 amount in atomic units");
    }
    return `new wallet(\`rho:rev:wallet\`), sender(\`rho:system:deployerId\`),
  result(\`rho:system:deployId\`), reply in {
  wallet!("transfer", (*sender, "${to}", ${amount}n), *reply) |
  for (@answer <- reply) {
    match answer {
      (true, _) => { result!(true) }
      _ => { result!(false) }
    }
  }
}`;
}

/** Explicit native payments. This API never selects a network or retries a payment. */
export class Protocol7Client {
    private readonly config: Readonly<Protocol7Config>;

    constructor(config: Protocol7Config) {
        if (!config.networkId.trim() || !config.shardId.trim()) {
            throw new Error("Expected a network ID and shard ID");
        }
        this.config = Object.freeze({
            ...config,
            observerUrl: baseUrl(config.observerUrl),
            validatorUrl: baseUrl(config.validatorUrl),
            genesisHash: hash(config.genesisHash),
        });
    }

    private async verify(validator: boolean) {
        const { validatorUrl, observerUrl, networkId, shardId, genesisHash } = this.config;
        const url = validator ? validatorUrl : observerUrl;
        const status = record(await request(url, "status"));
        if (
            status.isReady !== true ||
            status.isValidator !== validator ||
            status.isReadOnly !== !validator ||
            status.casperProtocolVersion !== 7 ||
            status.accountingAuthorityVersion !== 8 ||
            status.networkId !== networkId ||
            status.shardId !== shardId ||
            status.nativeTokenSymbol !== "ASI" ||
            status.nativeTokenDecimals !== 18
        ) {
            throw new Error("Protocol 7 node readiness, role or network profile mismatch");
        }
        const zero = await request(url, "blocks/0/0");
        if (!Array.isArray(zero) || zero.length !== 1) {
            throw new Error("Expected a single genesis block");
        }
        const info = blockInfo(zero[0]);
        if (info.blockNumber !== 0 || hash(info.blockHash) !== genesisHash) {
            throw new Error("Genesis block mismatch");
        }
        return status;
    }

    private async fees() {
        const status = await this.verify(true);
        const minimum = uint(status.minPhloPrice, MAX_U64) || 1n;
        const cap = uint(status.maxPhloLimit, MAX_U64);
        const phloLimit = this.config.phloLimit ?? (cap < 20_000n ? Number(cap) : 20_000);
        const phloPrice = this.config.phloPrice ?? minimum;
        if (
            !Number.isSafeInteger(phloLimit) || phloLimit < 1 || BigInt(phloLimit) > cap ||
            typeof phloPrice !== "bigint" || phloPrice < minimum
        ) {
            throw new Error("Invalid phlo price or limit for this validator");
        }
        const allowance = phloPrice * BigInt(phloLimit);
        if (allowance > MAX_U64) {
            throw new Error("Maximum charge exceeds uint64");
        }
        return { phloPrice, phloLimit, allowance };
    }

    /** Maximum charge in atomic units, independent of the transfer amount. */
    public async getFeeAllowance(): Promise<bigint> {
        return (await this.fees()).allowance;
    }

    private async latest() {
        return finalized(await request(
            this.config.observerUrl, "last-finalized-block?view=summary",
        ));
    }

    public async getBalance(address: string): Promise<bigint> {
        checkAddress(address);
        await this.verify(false);
        const { hash: blockHash } = await this.latest();
        const term = `new return, wallet(\`rho:rev:wallet\`), reply in {
  wallet!("balance", "${address}", *reply) |
  for (@answer <- reply) {
    match answer {
      (true, balance) => { return!(balance) }
      _ => { return!(-1) }
    }
  }
}`;
        const reply = await request(
            this.config.observerUrl, "explore-deploy-by-block-hash",
            { term, blockHash, usePreStateHash: false },
        );
        const value = expression(reply, blockHash);
        if (value?.type !== "ExprBigInt" && value?.type !== "ExprInt") {
            throw new Error("Missing native balance");
        }
        return uint(value.data);
    }

    private checkNetwork(client: Client): void {
        const { config } = client.getCurrentNetwork();
        if (
            config.nodeApiProfile !== NodeApiProfile.RUST ||
            config.nativeTokenDecimals !== 18 ||
            baseUrl(config.ValidatorURL) !== this.config.validatorUrl ||
            baseUrl(config.ReadOnlyURL) !== this.config.observerUrl ||
            (config.shardId !== undefined && config.shardId !== this.config.shardId)
        ) {
            throw new Error("Wallet network does not match the Protocol 7 endpoints");
        }
    }

    public async send(
        client: Client,
        { walletId, accountId, to, amount, onSigned }: Protocol7Transfer,
        password?: string,
    ): Promise<Protocol7Result> {
        const term = transferTerm(to, amount);
        if (typeof onSigned !== "function") {
            throw new Error("A deploy ID persistence callback is required");
        }
        this.checkNetwork(client);
        const sender = client.getAccount(walletId, accountId).getAddress();
        const balance = await this.getBalance(sender);
        const { phloPrice, phloLimit, allowance } = await this.fees();
        if (balance < amount + allowance) {
            throw new Error("Insufficient balance for amount and maximum fee");
        }

        this.checkNetwork(client);
        const signed = await client.signDeploy({
            walletId, accountId, term, phloPrice, phloLimit, shardId: this.config.shardId,
        }, password);
        const id = deployId(signed.signature);
        await onSigned(id);
        this.checkNetwork(client);
        try {
            const reply = await request(this.config.validatorUrl, "deploy", signed);
            if (reply === `Success!\nDeployId is: ${id}`) {
                return { deployId: id, status: "pending" };
            }
        } catch {
            // The validator might already have accepted the original deploy.
        }
        return {
            deployId: id, status: "unknown",
            detail: "Submission unconfirmed. Reconcile this ID without sending again.",
        };
    }

    /** Poll once by original deploy ID. No wallet access or resubmission. */
    public async reconcile(originalId: string): Promise<Protocol7Result> {
        const id = deployId(originalId);
        try {
            await Promise.all([this.verify(false), this.verify(true)]);
            return await this.checkOutcome(id);
        } catch {
            return {
                deployId: id, status: "unknown",
                detail: "Could not verify the payment. Keep the ID and reconcile later.",
            };
        }
    }

    private async checkOutcome(id: string): Promise<Protocol7Result> {
        const { observerUrl, validatorUrl } = this.config;
        const pending: Protocol7Result = { deployId: id, status: "pending" };
        const status = record(await request(validatorUrl, `deploy-finalization-status/${id}`));
        if (status.state === "Pending") return pending;
        if (status.state === "Failed" || status.state === "Expired" || status.state === "Rejected") {
            return { deployId: id, status: "failed", detail: status.state };
        }
        if (status.state !== "Finalized") throw new Error("Unrecognized deploy state");

        const orderingHash = hash(status.latest_block_hash);
        pending.orderingHash = orderingHash;
        const offered = record(await request(observerUrl, `deploy/offered/${id}/receipt`));
        if (offered.deployId !== id || offered.rejection != null) {
            throw new Error("Conflicting receipt");
        }
        if (offered.status === "ordered" || offered.status === "pending" || offered.status === "unknown") {
            return pending;
        }
        if (hash(offered.blockHash) !== orderingHash) throw new Error("Receipt block mismatch");
        if (offered.status === "notRetained") {
            return {
                ...pending, status: "unknown",
                detail: "Execution receipt no longer retained. Do not send again.",
            };
        }
        if (offered.status !== "executed") throw new Error("Missing execution status");

        const receipt = record(offered.receipt);
        uint(receipt.commPhlo, MAX_U64);
        uint(receipt.computePhlo, MAX_U64);
        switch (receipt.outcome) {
            case "NotRun": return pending;
            case "Exhausted":
            case "UserFailure":
            case "Conflicted":
            case "Overdrawn":
            case "Voided":
                return { ...pending, status: "failed", detail: receipt.outcome };
            case "Completed": break;
            default: throw new Error("Unrecognized receipt outcome");
        }

        // Completion of execution does not imply the native transfer succeeded.
        const order = finalized(await request(observerUrl, `block/${orderingHash}?view=summary`));
        if (order.hash !== orderingHash) throw new Error("Ordering block mismatch");
        const latest = await this.latest();
        if (latest.hash === orderingHash || latest.height <= order.height) return pending;
        const reply = await request(observerUrl, "data-at-name-by-block-hash", {
            name: { UnforgDeploy: { data: id } },
            blockHash: latest.hash,
            usePreStateHash: false,
        });
        const result = expression(reply, latest.hash);
        if (result === undefined) return pending;
        if (result.type !== "ExprBool" || typeof result.data !== "boolean") {
            throw new Error("Invalid payment reply");
        }
        return {
            ...pending,
            finalizedHash: latest.hash,
            status: result.data ? "confirmed" : "failed",
        };
    }
}
