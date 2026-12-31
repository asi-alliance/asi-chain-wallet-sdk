import {
    IDeployTermFactory,
    createCheckBalanceDeploy,
    createTransferDeploy,
} from "@domains/Deploy/factory";
import {
    createRustCheckBalanceDeploy,
    createRustTransferDeploy,
} from "@domains/Deploy/factory/rust";
import {
    createCanaryCheckBalanceDeploy,
    createCanaryTransferDeploy,
} from "@domains/Deploy/factory/canary";
import { NodeApiProfile } from "@domains/NodeApiProfile";

const SCALA_DEPLOY_TERMS: IDeployTermFactory = {
    createCheckBalanceDeploy,
    createTransferDeploy,
};

const RUST_DEPLOY_TERMS: IDeployTermFactory = {
    createCheckBalanceDeploy: createRustCheckBalanceDeploy,
    createTransferDeploy: createRustTransferDeploy,
};

const CANARY_DEPLOY_TERMS: IDeployTermFactory = {
    createCheckBalanceDeploy: createCanaryCheckBalanceDeploy,
    createTransferDeploy: createCanaryTransferDeploy,
};

export const createDeployTermFactory = (
    profile: NodeApiProfile,
    rustCanary = false,
): IDeployTermFactory => {
    switch (profile) {
        case NodeApiProfile.SCALA:
            return SCALA_DEPLOY_TERMS;

        case NodeApiProfile.RUST:
            return rustCanary ? CANARY_DEPLOY_TERMS : RUST_DEPLOY_TERMS;
    }
};
