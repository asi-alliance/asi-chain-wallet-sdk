import { Address } from "@domains/Wallet";
import { escapeRholangString } from "./index";

export const createRustCheckBalanceDeploy = (address: Address): string => {
    const escapedAddress = escapeRholangString(address);
    return `new return, wallet(\`rho:rev:wallet\`), balanceCh in {
        wallet!("balance", "${escapedAddress}", *balanceCh) |
        for (@result <- balanceCh) {
            match result {
                (true, balance) => return!(balance)
                (false, reason) => return!(reason)
            }
        }
    }`;
};

export const createRustTransferDeploy = (
    fromAddress: Address,
    toAddress: Address,
    amount: bigint,
): string => {
    if (amount <= 0n) {
        throw new Error("Transfer amount must be greater than zero");
    }
    if (amount > (1n << 63n) - 1n) {
        throw new Error("Native transfer amount exceeds i64::MAX");
    }
    const from = escapeRholangString(fromAddress);
    const to = escapeRholangString(toAddress);
    return `new wallet(\`rho:rev:wallet\`), deployId(\`rho:system:deployId\`),
        deployerId(\`rho:system:deployerId\`), addressOps(\`rho:vault:address\`),
        stdout(\`rho:io:stdout\`), fromCh, resultCh in {
        addressOps!("fromDeployerId", *deployerId, *fromCh) |
        for (@sender <- fromCh) {
            if (sender == "${from}") {
                wallet!("transfer", (*deployerId, "${to}", ${amount}), *resultCh)
            } else { resultCh!((false, "Sender does not match deployer")) }
        } |
        for (@result <- resultCh) {
            deployId!(result) |
            match result {
                (true, Nil) => stdout!(("Transfer successful:", ${amount}, "tokens"))
                (false, reason) => stdout!(("Transfer failed:", reason))
            }
        }
    }`;
};
