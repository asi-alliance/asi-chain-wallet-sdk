import { useState, type FormEvent, type ReactElement } from "react";
import {
    DEFAULT_NODE_API_PROFILE,
    INetworkConfig,
    MAX_NATIVE_TOKEN_DECIMALS,
    NATIVE_TOKEN_DECIMALS_AMOUNT,
    NODE_API_PROFILE_DESCRIPTORS,
    NetworkName,
    validateUrl,
} from "asi-wallet-sdk";
import { toIntegerRangeError, toNodeApiProfile } from "../../sdk-react-kit";

export interface INetworkModalPayload {
    name: NetworkName;
    config: INetworkConfig;
}

export interface INetworkModalProps {
    mode: "add" | "edit";
    title?: string;
    initialName?: string;
    initialConfig?: INetworkConfig;
    onSubmit: (payload: INetworkModalPayload) => void;
    onClose?: () => void;
}

const NetworkModal = ({
    mode,
    title,
    initialName = "",
    initialConfig,
    onSubmit,
    onClose,
}: INetworkModalProps): ReactElement => {
    const [localError, setLocalError] = useState<string | null>(null);

    const computedTitle = title ?? (mode === "add" ? "Add network" : "Edit network");

    const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        setLocalError(null);

        const formData = new FormData(event.currentTarget);

        const name = ((formData.get("name") as string) ?? "").trim();

        if (!name) {
            setLocalError("Network name is required.");
            return;
        }

        const nativeTokenDecimals = (
            (formData.get("nativeTokenDecimals") as string) ?? ""
        ).trim();

        const decimalsError: string | null = toIntegerRangeError(
            nativeTokenDecimals,
            {
                label: "Native token decimals",
                min: 0,
                max: MAX_NATIVE_TOKEN_DECIMALS,
            },
        );

        if (decimalsError) {
            setLocalError(decimalsError);
            return;
        }

        const config: INetworkConfig = {
            ValidatorURL: ((formData.get("validatorUrl") as string) ?? "").trim(),
            ReadOnlyURL: ((formData.get("readOnlyUrl") as string) ?? "").trim(),
            IndexerURL: ((formData.get("indexerUrl") as string) ?? "").trim(),
            BridgeBackendURL:
                ((formData.get("bridgeBackendUrl") as string) ?? "").trim() ||
                undefined,
            ExplorerURL:
                ((formData.get("explorerUrl") as string) ?? "").trim() ||
                undefined,
            FaucetURL:
                ((formData.get("faucetUrl") as string) ?? "").trim() ||
                undefined,
            nodeApiProfile: toNodeApiProfile(formData.get("nodeApiProfile")),
            nativeTokenDecimals: Number(nativeTokenDecimals),
            shardId: String(formData.get("shardId") ?? "").trim() || undefined,
        };

        const urlFields: { label: string; value?: string }[] = [
            { label: "Validator URL", value: config.ValidatorURL },
            { label: "Read-only URL", value: config.ReadOnlyURL },
            { label: "Indexer URL", value: config.IndexerURL },
            { label: "Bridge backend URL", value: config.BridgeBackendURL },
            { label: "Explorer URL", value: config.ExplorerURL },
            { label: "Faucet URL", value: config.FaucetURL },
        ];

        for (const { label, value } of urlFields) {
            if (value === undefined) {
                continue;
            }

            const { isValid, error } = validateUrl(value);

            if (!isValid) {
                setLocalError(`${label}: ${error}`);
                return;
            }
        }

        onSubmit({ name, config });
    };

    return (
        <div className="network-modal__overlay">
            <div className="network-modal__content">
                <div className="network-modal__header">
                    <h2 className="network-modal__title">{computedTitle}</h2>
                    <button
                        className="network-modal__close"
                        type="button"
                        onClick={onClose}
                        aria-label="Close"
                    >
                        ×
                    </button>
                </div>

                <form className="network-modal__form" onSubmit={handleSubmit}>
                    <div className="network-modal__row">
                        <label htmlFor="name">Name</label>
                        <input
                            id="name"
                            name="name"
                            type="text"
                            autoComplete="off"
                            defaultValue={initialName}
                            required
                        />
                    </div>

                    <div className="network-modal__row">
                        <label htmlFor="nodeApiProfile">Node API profile</label>
                        <select
                            id="nodeApiProfile"
                            name="nodeApiProfile"
                            defaultValue={
                                initialConfig?.nodeApiProfile ??
                                DEFAULT_NODE_API_PROFILE
                            }
                        >
                            {Object.values(NODE_API_PROFILE_DESCRIPTORS).map(
                                (descriptor) => (
                                    <option
                                        key={descriptor.profile}
                                        value={descriptor.profile}
                                    >
                                        {`${descriptor.label} (${descriptor.stability})`}
                                    </option>
                                ),
                            )}
                        </select>
                    </div>

                    <div className="network-modal__row">
                        <label htmlFor="nativeTokenDecimals">
                            Native token decimals
                        </label>
                        <input
                            id="nativeTokenDecimals"
                            name="nativeTokenDecimals"
                            type="number"
                            min={0}
                            max={MAX_NATIVE_TOKEN_DECIMALS}
                            step={1}
                            defaultValue={
                                initialConfig?.nativeTokenDecimals ??
                                NATIVE_TOKEN_DECIMALS_AMOUNT
                            }
                        />
                    </div>

                    <div className="network-modal__row">
                        <label htmlFor="shardId">Signing shard (optional)</label>
                        <input
                            id="shardId"
                            name="shardId"
                            type="text"
                            autoComplete="off"
                            defaultValue={initialConfig?.shardId ?? ""}
                            placeholder="From validator status"
                        />
                    </div>

                    <div className="network-modal__row">
                        <label htmlFor="validatorUrl">Validator URL</label>
                        <input
                            id="validatorUrl"
                            name="validatorUrl"
                            type="text"
                            autoComplete="off"
                            defaultValue={initialConfig?.ValidatorURL ?? ""}
                        />
                    </div>

                    <div className="network-modal__row">
                        <label htmlFor="readOnlyUrl">Read-only URL</label>
                        <input
                            id="readOnlyUrl"
                            name="readOnlyUrl"
                            type="text"
                            autoComplete="off"
                            defaultValue={initialConfig?.ReadOnlyURL ?? ""}
                        />
                    </div>

                    <div className="network-modal__row">
                        <label htmlFor="indexerUrl">Indexer URL</label>
                        <input
                            id="indexerUrl"
                            name="indexerUrl"
                            type="text"
                            autoComplete="off"
                            defaultValue={initialConfig?.IndexerURL ?? ""}
                        />
                    </div>

                    <div className="network-modal__row">
                        <label htmlFor="bridgeBackendUrl">
                            Bridge backend URL (optional)
                        </label>
                        <input
                            id="bridgeBackendUrl"
                            name="bridgeBackendUrl"
                            type="text"
                            autoComplete="off"
                            defaultValue={initialConfig?.BridgeBackendURL ?? ""}
                        />
                    </div>

                    <div className="network-modal__row">
                        <label htmlFor="explorerUrl">Explorer URL (optional)</label>
                        <input
                            id="explorerUrl"
                            name="explorerUrl"
                            type="text"
                            autoComplete="off"
                            defaultValue={initialConfig?.ExplorerURL ?? ""}
                        />
                    </div>

                    <div className="network-modal__row">
                        <label htmlFor="faucetUrl">Faucet URL (optional)</label>
                        <input
                            id="faucetUrl"
                            name="faucetUrl"
                            type="text"
                            autoComplete="off"
                            defaultValue={initialConfig?.FaucetURL ?? ""}
                        />
                    </div>

                    {localError && (
                        <div className="network-modal__error">{localError}</div>
                    )}

                    <div className="network-modal__actions">
                        <button
                            className="network-modal__button"
                            type="submit"
                        >
                            Submit
                        </button>
                        <button
                            className="network-modal__button network-modal__button--secondary"
                            type="button"
                            onClick={onClose}
                        >
                            Cancel
                        </button>
                    </div>
                </form>
            </div>
        </div>
    );
};

export default NetworkModal;
