import { DEFAULT_POS_PHLO_LIMIT } from "@config/index";
import ApiClientManager from "@domains/ApiClientManager";
import { UnsupportedValidatorOperationError } from "@domains/CustomError";
import { createRustBondDeploy, createRustWithdrawDeploy } from "@domains/Deploy/factory/rust";
import { NodeApiProfile } from "@domains/NodeApiProfile";
import type ObserverClient from "@domains/ObserverClient";
import type {
    IReservedOperationResult,
    IValidatorOperationResult,
    TValidatorDeployDetails,
} from "@domains/ReservationAdapter";
import { DEPLOY_DEFAULTS, IPreparedDeploy } from "@fabrics/deployPhlo";
import PosResultReader from "@services/PosResultReader";
import type { IDeployExecutionResult } from "@services/TransactionReservationsManager";
import { ensureValid, validatePositiveUint256, validateValidatorOperationKind } from "@utils/validators";

export default class ValidatorOperation {
    public readonly stake: bigint;
    public readonly details: IPreparedDeploy;
    private readonly observer: ObserverClient;

    private static ensureSupported(kind: unknown): void {
        const { config } = ApiClientManager.getInstance().getCurrentNetwork();
        if (config.nodeApiProfile !== NodeApiProfile.RUST) {
            throw new UnsupportedValidatorOperationError();
        }
        ensureValid(validateValidatorOperationKind(kind), { context: "ValidatorOperation" });
    }

    public static validate(details: TValidatorDeployDetails): void {
        ValidatorOperation.ensureSupported(details.kind);
        if (details.kind === "bond") {
            ensureValid(validatePositiveUint256(details.stake, "Bond stake"), { context: "ValidatorOperation" });
        }
    }

    constructor(details: TValidatorDeployDetails) {
        const { kind, phloLimit, phloPrice, shardId } = details;
        ValidatorOperation.ensureSupported(kind);
        this.stake = kind === "bond" ? details.stake : 0n;
        this.details = {
            term: kind === "bond" ? createRustBondDeploy(this.stake) : createRustWithdrawDeploy(),
            phloLimit,
            phloPrice,
            shardId,
            [DEPLOY_DEFAULTS]: { phloLimit: DEFAULT_POS_PHLO_LIMIT },
        };
        this.observer = ApiClientManager.getInstance().getObserverClient();
    }

    public result(
        operation: IReservedOperationResult,
        waitForExecution: () => Promise<IDeployExecutionResult>,
        signal: AbortSignal,
    ): IValidatorOperationResult {
        const reader = new PosResultReader(this.observer, waitForExecution, signal);
        return { ...operation, getPosResult: reader.getPosResult };
    }
}
