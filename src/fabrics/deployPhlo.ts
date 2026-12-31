import { DEFAULT_PHLO_LIMIT } from "@config/index";
import type { TDeployDetails } from "@services/TransactionService";
import { isUint256 } from "@utils/index";

export interface IDeployPhlo {
    phloLimit: number;
    phloPrice: bigint;
    maxPhloCharge: bigint;
}

// Wallet copies deploy details when building the signing payload. Keep internal
// defaults separate from caller-supplied fields and serialized deploy data.
export const DEPLOY_DEFAULTS = Symbol("deployDefaults");

export interface IPreparedDeploy extends TDeployDetails {
    [DEPLOY_DEFAULTS]?: { phloLimit: number };
}

export const getDeployDefaults = (details: IPreparedDeploy) => details[DEPLOY_DEFAULTS];

export const getDefaultPhloLimit = (
    maxPhloLimit: bigint | null,
    defaultLimit: number = DEFAULT_PHLO_LIMIT,
): number =>
    maxPhloLimit !== null && maxPhloLimit < BigInt(defaultLimit)
        ? Number(maxPhloLimit)
        : defaultLimit;

export const createDeployPhlo = (
    details: Pick<TDeployDetails, "phloLimit" | "phloPrice">,
    defaultPhloPrice: bigint,
    maxPhloLimit: bigint | null = null,
): IDeployPhlo => {
    const phloLimit: number =
        details.phloLimit ?? getDefaultPhloLimit(maxPhloLimit);
    const phloPrice: bigint = BigInt(details.phloPrice ?? defaultPhloPrice);
    const maxPhloCharge: bigint = BigInt(phloLimit) * phloPrice;

    if (!isUint256(maxPhloCharge)) {
        throw new Error(
            "createDeployPhlo: Maximum phlo charge exceeds uint256",
        );
    }

    return { phloLimit, phloPrice, maxPhloCharge };
};
