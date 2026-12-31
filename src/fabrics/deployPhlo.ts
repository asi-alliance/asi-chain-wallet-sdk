import { DEFAULT_PHLO_LIMIT, RUST_CANARY_PHLO_LIMIT } from "@config/index";
import type { TDeployDetails } from "@services/TransactionService";
import { isUint256 } from "@utils/index";

export interface IDeployPhlo {
    phloLimit: number;
    phloPrice: bigint;
    maxPhloCharge: bigint;
}

const getDefaultPhloLimit = (maxPhloLimit: bigint | null, rustCanary: boolean): number => {
    const limit = rustCanary ? RUST_CANARY_PHLO_LIMIT : DEFAULT_PHLO_LIMIT;
    return maxPhloLimit !== null && maxPhloLimit < BigInt(limit)
        ? Number(maxPhloLimit)
        : limit;
};

export const createDeployPhlo = (
    details: Pick<TDeployDetails, "phloLimit" | "phloPrice">,
    defaultPhloPrice: bigint,
    maxPhloLimit: bigint | null = null,
    rustCanary = false,
): IDeployPhlo => {
    const phloLimit: number =
        details.phloLimit ?? getDefaultPhloLimit(maxPhloLimit, rustCanary);
    const phloPrice: bigint = BigInt(details.phloPrice ?? defaultPhloPrice);
    const maxPhloCharge: bigint = BigInt(phloLimit) * phloPrice;

    if (!isUint256(maxPhloCharge)) {
        throw new Error(
            "createDeployPhlo: Maximum phlo charge exceeds uint256",
        );
    }

    return { phloLimit, phloPrice, maxPhloCharge };
};
