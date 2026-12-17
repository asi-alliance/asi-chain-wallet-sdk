import { useCallback, useEffect, useRef, useState } from "react";
import {
    Address,
    Client,
    ClientEvent,
    IAccountKeyfile,
    ICreatedAccountData,
    IDeployRequest,
    IDeployWatchCallbacks,
    IDeployWatchHandle,
    IDeployWatchOptions,
    IImportWalletKeyfileOptions,
    IKeyfileAccountsImportResult,
    IKeyfileImportPreview,
    INetworkConfig,
    INetworkRecord,
    INetworksState,
    INetworkUpdate,
    IReservedOperationResult,
    ITransactionReservation,
    ISignDeployRequest,
    ITransferRequest,
    IWalletKeyfile,
    IWalletMetadata,
    MnemonicStrength,
    NetworkId,
    NetworkName,
    SignedResult,
    TReservationsByWallet,
    TTransactionReservationRequest,
    TUnsubscribe,
    Wallet,
} from "asi-wallet-sdk";
import { init } from "../helpers";

export interface ICreateHDWalletInput {
    name: string;
    mnemonic: string;
}

export interface ICreatePkWalletInput {
    name: string;
    privateKey: Uint8Array;
}

const useSdk = () => {
    const [client, setClient] = useState<Client | null>(null);
    const [initError, setInitError] = useState<unknown>(null);
    const [walletsMetadata, setWalletsMetadata] = useState<IWalletMetadata[]>(
        [],
    );
    const [openWallets, setOpenWallets] = useState<Wallet[]>([]);
    const [networkRecords, setNetworkRecords] = useState<INetworkRecord[]>([]);
    const [currentNetwork, setCurrentNetwork] = useState<INetworkRecord | null>(
        null,
    );
    const [reservationsByWallet, setReservationsByWallet] =
        useState<TReservationsByWallet>({});
    const [busyNetworkIds, setBusyNetworkIds] = useState<NetworkId[]>([]);
    const [lockedWalletIds, setLockedWalletIds] = useState<string[]>([]);

    const clientRef = useRef<Client | null>(null);

    const refresh = useCallback(
        async (activeClient?: Client): Promise<void> => {
            const currentClient = activeClient ?? clientRef.current;

            if (!currentClient) {
                return;
            }

            const walletManager = currentClient.getWalletManager();

            setWalletsMetadata(await walletManager.getPublicWalletsMetadata());
            setOpenWallets([...walletManager.getAll()]);
        },
        [],
    );

    const applyNetworksState = useCallback(
        ({ networks, selectedNetwork }: INetworksState): void => {
            setNetworkRecords(networks);
            setCurrentNetwork(selectedNetwork);
        },
        [],
    );

    useEffect(() => {
        let disposed = false;

        const initialize = async (): Promise<void> => {
            let createdClient: Client;

            try {
                createdClient = await init();
            } catch (error) {
                console.error(error);

                if (!disposed) {
                    setInitError(error);
                }

                return;
            }

            if (disposed) {
                await createdClient.close();

                return;
            }

            clientRef.current = createdClient;
            setClient(createdClient);
            applyNetworksState(createdClient.getNetworksState());

            await refresh(createdClient);
        };

        initialize();

        return () => {
            disposed = true;
            void clientRef.current?.close();
            clientRef.current = null;
        };
    }, [refresh, applyNetworksState]);

    useEffect(() => {
        if (!client) {
            return;
        }

        const eventBus = client.getEventBus();

        const unsubscribes: TUnsubscribe[] = [
            eventBus.on(ClientEvent.WALLETS_CHANGED, () => {
                void refresh();
            }),
            eventBus.on(ClientEvent.ACCOUNTS_CHANGED, () => {
                void refresh();
            }),
            eventBus.on(ClientEvent.NETWORKS_CHANGED, applyNetworksState),
            eventBus.on(
                ClientEvent.RESERVATIONS_CHANGED,
                (reservationsByWallet: TReservationsByWallet) => {
                    setReservationsByWallet(reservationsByWallet);
                },
            ),
            eventBus.on(
                ClientEvent.NETWORK_BUSY_CHANGED,
                (networkId: NetworkId, isBusy: boolean) => {
                    setBusyNetworkIds((currentIds: NetworkId[]) => {
                        const restIds: NetworkId[] = currentIds.filter(
                            (id: NetworkId) => id !== networkId,
                        );

                        return isBusy ? [...restIds, networkId] : restIds;
                    });
                },
            ),
            eventBus.on(ClientEvent.WALLET_LOCKED, (walletId: string) => {
                setLockedWalletIds((currentIds: string[]) =>
                    currentIds.includes(walletId)
                        ? currentIds
                        : [...currentIds, walletId],
                );
            }),
        ];

        return () => {
            for (const unsubscribe of unsubscribes) {
                unsubscribe();
            }
        };
    }, [client, refresh, applyNetworksState]);

    const requireClient = useCallback((): Client => {
        if (!clientRef.current) {
            throw new Error("SDK client is not ready yet");
        }

        return clientRef.current;
    }, []);

    const generateMnemonic = useCallback(
        (strength?: MnemonicStrength): string =>
            requireClient().generateMnemonic(strength),
        [requireClient],
    );

    const generatePrivateKey = useCallback(
        (): Uint8Array => requireClient().generatePrivateKey(),
        [requireClient],
    );

    const createHDWallet = useCallback(
        async (
            input: ICreateHDWalletInput,
            password: string,
        ): Promise<Wallet> => {
            const wallet = await requireClient().createHDWallet(
                { mnemonic: input.mnemonic, accountName: input.name },
                password,
            );

            await refresh();

            return wallet;
        },
        [requireClient, refresh],
    );

    const createPrivateKeyWallet = useCallback(
        async (
            input: ICreatePkWalletInput,
            password: string,
        ): Promise<Wallet> => {
            const wallet = await requireClient().createPrivateKeyWallet(
                { privateKey: input.privateKey, accountName: input.name },
                password,
            );

            await refresh();

            return wallet;
        },
        [requireClient, refresh],
    );

    const forgetLockedWallet = useCallback((walletId: string): void => {
        setLockedWalletIds((currentIds: string[]) =>
            currentIds.filter((id: string) => id !== walletId),
        );
    }, []);

    const syncWalletLock = useCallback((walletId: string): void => {
        const currentClient = clientRef.current;

        if (!currentClient) {
            return;
        }

        const isUnlocked: boolean = currentClient.isWalletUnlocked(walletId);

        setLockedWalletIds((currentIds: string[]) => {
            const isTracked: boolean = currentIds.includes(walletId);

            if (isUnlocked) {
                return isTracked
                    ? currentIds.filter((id: string) => id !== walletId)
                    : currentIds;
            }

            return isTracked ? currentIds : [...currentIds, walletId];
        });
    }, []);

    const withSessionSync = useCallback(
        async <T>(walletId: string, action: () => Promise<T>): Promise<T> => {
            try {
                return await action();
            } finally {
                syncWalletLock(walletId);
            }
        },
        [syncWalletLock],
    );

    const openWallet = useCallback(
        async (signerId: string, password: string): Promise<Wallet> => {
            const wallet = await requireClient().openWallet(signerId, password);

            forgetLockedWallet(wallet.getId());

            await refresh();

            return wallet;
        },
        [requireClient, refresh, forgetLockedWallet],
    );

    const closeWallet = useCallback(
        (walletId: string): void => {
            requireClient().closeWallet(walletId);

            forgetLockedWallet(walletId);
        },
        [requireClient, forgetLockedWallet],
    );

    const closeAllWallets = useCallback((): void => {
        requireClient().closeAllWallets();

        setLockedWalletIds([]);
    }, [requireClient]);

    const lockWallet = useCallback(
        (walletId: string): void => {
            requireClient().lockWallet(walletId);
        },
        [requireClient],
    );

    const unlockWallet = useCallback(
        async (walletId: string, password: string): Promise<void> => {
            await requireClient().unlockWallet(walletId, password);

            forgetLockedWallet(walletId);
        },
        [requireClient, forgetLockedWallet],
    );

    const isWalletLocked = useCallback(
        (walletId: string): boolean => lockedWalletIds.includes(walletId),
        [lockedWalletIds],
    );

    const removeWallet = useCallback(
        async (walletId: string): Promise<void> => {
            await requireClient().removeWallet(walletId);

            forgetLockedWallet(walletId);

            await refresh();
        },
        [requireClient, refresh, forgetLockedWallet],
    );

    const deriveAccount = useCallback(
        async (
            walletId: string,
            name: string,
            password: string,
        ): Promise<ICreatedAccountData> => {
            const result = await requireClient().deriveAccount(
                walletId,
                name,
                password,
            );

            await refresh();

            return result;
        },
        [requireClient, refresh],
    );

    const renameAccount = useCallback(
        async (
            walletId: string,
            accountId: string,
            name: string,
        ): Promise<void> => {
            await requireClient().renameAccount(walletId, accountId, name);

            await refresh();
        },
        [requireClient, refresh],
    );

    const hideAccount = useCallback(
        async (walletId: string, accountId: string): Promise<void> => {
            await requireClient().hideAccount(walletId, accountId);

            await refresh();
        },
        [requireClient, refresh],
    );

    const unhideAccount = useCallback(
        async (walletId: string, accountId: string): Promise<void> => {
            await requireClient().unhideAccount(walletId, accountId);

            await refresh();
        },
        [requireClient, refresh],
    );

    const setNetwork = useCallback(
        (networkId: NetworkId): void => {
            requireClient().setNetwork(networkId);
        },
        [requireClient],
    );

    const addNetwork = useCallback(
        (
            name: NetworkName,
            config: INetworkConfig,
        ): Promise<INetworkRecord> => requireClient().addNetwork(name, config),
        [requireClient],
    );

    const updateNetwork = useCallback(
        (networkId: NetworkId, update: INetworkUpdate): Promise<void> =>
            requireClient().updateNetwork(networkId, update),
        [requireClient],
    );

    const removeNetwork = useCallback(
        (networkId: NetworkId): Promise<void> =>
            requireClient().removeNetwork(networkId),
        [requireClient],
    );

    const transfer = useCallback(
        (
            request: ITransferRequest,
            password?: string,
        ): Promise<IReservedOperationResult> =>
            withSessionSync(request.walletId, () =>
                requireClient().transfer(request, password),
            ),
        [requireClient, withSessionSync],
    );

    const deploy = useCallback(
        (
            request: IDeployRequest,
            password?: string,
        ): Promise<IReservedOperationResult> =>
            withSessionSync(request.walletId, () =>
                requireClient().deploy(request, password),
            ),
        [requireClient, withSessionSync],
    );

    const signDeploy = useCallback(
        (
            request: ISignDeployRequest,
            password?: string,
        ): Promise<SignedResult> =>
            withSessionSync(request.walletId, () =>
                requireClient().signDeploy(request, password),
            ),
        [requireClient, withSessionSync],
    );

    const isWalletUnlocked = useCallback(
        (walletId: string): boolean =>
            requireClient().isWalletUnlocked(walletId),
        [requireClient],
    );

    const exploreDeploy = useCallback(
        (rholang: string): Promise<unknown> =>
            requireClient().exploreDeploy(rholang),
        [requireClient],
    );

    const watchDeploy = useCallback(
        (
            deployId: string,
            callbacks?: IDeployWatchCallbacks,
            options?: IDeployWatchOptions,
        ): IDeployWatchHandle =>
            requireClient().watchDeploy(deployId, callbacks, options),
        [requireClient],
    );

    const getExportedAccountData = useCallback(
        (walletId: string, accountId: string): IAccountKeyfile =>
            requireClient().getExportedAccountData(walletId, accountId),
        [requireClient],
    );

    const exportWalletKeyfile = useCallback(
        (walletId: string, password: string): Promise<IWalletKeyfile> =>
            requireClient().exportWalletKeyfile(walletId, password),
        [requireClient],
    );

    const previewWalletKeyfileImport = useCallback(
        (source: string, password: string): Promise<IKeyfileImportPreview> =>
            requireClient().previewWalletKeyfileImport(source, password),
        [requireClient],
    );

    const importWalletKeyfile = useCallback(
        async (
            source: string,
            password: string,
            options?: IImportWalletKeyfileOptions,
        ): Promise<Wallet> => {
            const wallet = await requireClient().importWalletKeyfile(
                source,
                password,
                options,
            );

            await refresh();

            return wallet;
        },
        [requireClient, refresh],
    );

    const importKeyfileAccounts = useCallback(
        async (
            source: string,
            password: string,
            options?: IImportWalletKeyfileOptions,
        ): Promise<IKeyfileAccountsImportResult> => {
            const result = await requireClient().importKeyfileAccounts(
                source,
                password,
                options,
            );

            await refresh();

            return result;
        },
        [requireClient, refresh],
    );

    const getBalance = useCallback(
        (address: Address): Promise<bigint> =>
            requireClient().getBalance(address),
        [requireClient],
    );

    const getAvailableBalance = useCallback(
        (walletId: string, accountId: string): Promise<bigint> =>
            requireClient().getAvailableBalance(walletId, accountId),
        [requireClient],
    );

    const getTransferGasReserve = useCallback(
        (): bigint => requireClient().getTransferGasReserve(),
        [requireClient],
    );

    const getMinPhloPrice = useCallback(
        (): Promise<bigint> => requireClient().getMinPhloPrice(),
        [requireClient],
    );

    const getMaxPhloLimit = useCallback(
        (): Promise<bigint | null> => requireClient().getMaxPhloLimit(),
        [requireClient],
    );

    const getReservations = useCallback(
        (walletId: string): Promise<ITransactionReservation[]> =>
            requireClient().getReservations(walletId),
        [requireClient],
    );

    const addTransactionReservation = useCallback(
        (
            request: TTransactionReservationRequest,
            password?: string,
        ): Promise<ITransactionReservation> =>
            withSessionSync(request.walletId, () =>
                requireClient().addTransactionReservation(request, password),
            ),
        [requireClient, withSessionSync],
    );

    const updateTransactionReservation = useCallback(
        (
            reservationId: string,
            request: TTransactionReservationRequest,
            password?: string,
        ): Promise<ITransactionReservation> =>
            withSessionSync(request.walletId, () =>
                requireClient().updateTransactionReservation(
                    reservationId,
                    request,
                    password,
                ),
            ),
        [requireClient, withSessionSync],
    );

    const removeTransactionReservation = useCallback(
        (
            walletId: string,
            reservationId: string,
        ): Promise<ITransactionReservation> =>
            requireClient().removeTransactionReservation(
                walletId,
                reservationId,
            ),
        [requireClient],
    );

    const hasNetworkReservations = useCallback(
        (networkId?: NetworkId): boolean =>
            requireClient().hasNetworkReservations(networkId),
        [requireClient],
    );

    const isNetworkBusy = useCallback(
        (networkId: NetworkId): boolean => busyNetworkIds.includes(networkId),
        [busyNetworkIds],
    );

    const isCurrentNetworkBusy: boolean =
        currentNetwork !== null && busyNetworkIds.includes(currentNetwork.id);

    const clearPersistence = useCallback(async (): Promise<void> => {
        await requireClient().clearPersistence();

        setLockedWalletIds([]);

        await refresh();
    }, [requireClient, refresh]);

    return {
        client,
        isReady: client !== null,
        initError,
        walletsMetadata,
        openWallets,
        reservationsByWallet,
        networkRecords,
        currentNetwork,
        setNetwork,
        addNetwork,
        updateNetwork,
        removeNetwork,
        generateMnemonic,
        generatePrivateKey,
        createHDWallet,
        createPrivateKeyWallet,
        openWallet,
        closeWallet,
        closeAllWallets,
        lockWallet,
        unlockWallet,
        isWalletLocked,
        removeWallet,
        deriveAccount,
        renameAccount,
        hideAccount,
        unhideAccount,
        transfer,
        deploy,
        signDeploy,
        isWalletUnlocked,
        exploreDeploy,
        watchDeploy,
        getExportedAccountData,
        exportWalletKeyfile,
        previewWalletKeyfileImport,
        importWalletKeyfile,
        importKeyfileAccounts,
        getBalance,
        getAvailableBalance,
        getTransferGasReserve,
        getMinPhloPrice,
        getMaxPhloLimit,
        getReservations,
        addTransactionReservation,
        updateTransactionReservation,
        removeTransactionReservation,
        hasNetworkReservations,
        isNetworkBusy,
        isCurrentNetworkBusy,
        clearPersistence,
    };
};

export type UseSdkValue = ReturnType<typeof useSdk>;
export { useSdk };
