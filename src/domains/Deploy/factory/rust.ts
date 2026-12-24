import { Address } from "@domains/Wallet";
import { MAX_INT64 } from "@utils/constants";
import { isUint256 } from "@utils/guards";
import { escapeRholangString } from "./index";

export const createRustCheckBalanceDeploy = (address: Address): string => {
    const escapedAddress = escapeRholangString(address);

    return `
    new return, rl(\`rho:registry:lookup\`), systemVaultCh, vaultCh, balanceCh in {
            rl!(\`rho:vault:system\`, *systemVaultCh) |
            for (@(_, SystemVault) <- systemVaultCh) {
                @SystemVault!("findOrCreate", "${escapedAddress}", *vaultCh) |
                for (@either <- vaultCh) {
                    match either {
                        (true, vault) => {
                            @vault!("balance", *balanceCh) |
                            for (@balance <- balanceCh) {
                                return!(balance)
                            }
                        }
                        (false, errorMsg) => {
                            return!(errorMsg)
                        }
                    }
                }
            }
        }
    `;
};

export const createRustTransferDeploy = (
    fromAddress: Address,
    toAddress: Address,
    amount: bigint,
) => {
    if (amount <= 0n) {
        throw new Error("Transfer amount must be greater than zero");
    }

    if (!isUint256(amount)) {
        throw new Error("Transfer amount exceeds uint256");
    }

    const escapedFromAddress = escapeRholangString(fromAddress);
    const escapedToAddress = escapeRholangString(toAddress);
    const amountString: string =
        amount > MAX_INT64 ? `${amount}n` : amount.toString();

    return `
        new
            deployerId(\`rho:system:deployerId\`),
            stdout(\`rho:io:stdout\`),
             rl(\`rho:registry:lookup\`),
            systemVaultCh,
            vaultCh,
            toVaultCh,
            systemVaultKeyCh,
            resultCh
        in {
            rl!(\`rho:vault:system\`, *systemVaultCh) |
            for (@(_, SystemVault) <- systemVaultCh) {
            @SystemVault!("findOrCreate", "${escapedFromAddress}", *vaultCh) |
            @SystemVault!("findOrCreate", "${escapedToAddress}", *toVaultCh) |
            @SystemVault!("deployerAuthKey", *deployerId, *systemVaultKeyCh) |
            for (@(true, vault) <- vaultCh; key <- systemVaultKeyCh; @(true, toVault) <- toVaultCh) {
                @vault!("transfer", "${escapedToAddress}", ${amountString}, *key, *resultCh) |
                for (@result <- resultCh) {
                match result {
                    (true, Nil) => {
                    stdout!(("Transfer successful:", ${amountString}, "tokens"))
                    }
                    (false, reason) => {
                    stdout!(("Transfer failed:", reason))
                    }
                }
                }
            } |
            for (@(false, errorMsg) <- vaultCh) {
                stdout!(("Sender vault error:", errorMsg))
            } |
            for (@(false, errorMsg) <- toVaultCh) {
                stdout!(("Destination vault error:", errorMsg))
            }
            }
        }
    `;
};

const createRustPoSDeploy = (call: string): string => `
    new deployId(\`rho:system:deployId\`),
        deployerId(\`rho:system:deployerId\`),
        rl(\`rho:registry:lookup\`),
        poSCh,
        resultCh
    in {
        rl!(\`rho:system:pos\`, *poSCh) |
        for (@(_, PoS) <- poSCh) { ${call} } |
        for (@result <- resultCh) { deployId!(result) }
    }
`;

export const ensureValidBondStake = (stake: unknown): void => {
    if (typeof stake !== "bigint") {
        throw new Error("Bond stake must be a bigint");
    }

    if (stake <= 0n) {
        throw new Error("Bond stake must be greater than zero");
    }

    if (!isUint256(stake)) {
        throw new Error("Bond stake exceeds uint256");
    }
};

export const createRustBondDeploy = (stake: bigint): string => {
    ensureValidBondStake(stake);

    return createRustPoSDeploy(
        `@PoS!("bond", *deployerId, ${stake}n, *resultCh)`,
    );
};

export const createRustWithdrawDeploy = (): string =>
    createRustPoSDeploy(`@PoS!("withdraw", *deployerId, *resultCh)`);
