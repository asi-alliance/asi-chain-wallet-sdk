import Account from "@domains/Account";
import SecretsProvider from "@domains/SecretsProvider";
import Wallet from "@domains/Wallet";
import { WalletTypes } from "@domains/Signer";
import CryptoService, { EncryptedData } from "@services/Crypto";
import WalletOperationGuardService from "@services/WalletOperationGuard";

export interface IKeyfileAccount {
    name: string;
    address: string;
    index: number | null;
}

export interface IKeyfileWalletAccount {
    name: string;
    index: number | null;
    hidden?: boolean;
}

export interface IKeyfileWalletAccounts {
    accounts: IKeyfileWalletAccount[];
    nextDerivationIndex?: number;
}

export interface IKeyfileWallet {
    walletType: WalletTypes;
    encryptedPrivateData: EncryptedData;
    encryptedAccounts: EncryptedData;
}

export default class KeyfileSerializer {
    public static serializeAccount = (account: Account): IKeyfileAccount => {
        return {
            name: account.getName(),
            address: account.getAddress(),
            index: account.getIndex(),
        };
    };

    public static serializeWalletAccount = (
        account: Account,
    ): IKeyfileWalletAccount => {
        return {
            name: account.getName(),
            index: account.getIndex(),
            ...(account.isHidden() ? { hidden: true } : {}),
        };
    };

    public static serializeWallet = async (
        wallet: Wallet,
        passwordProvider: SecretsProvider,
        persistedNextDerivationIndex?: number,
    ): Promise<IKeyfileWallet> => {
        return WalletOperationGuardService.getInstance().runWalletExport(
            wallet.getSigner().getId(),
            async () => {
                const accounts: IKeyfileWalletAccount[] = [
                    ...wallet.getAccounts(),
                    ...wallet.getHiddenAccounts(),
                ].map(KeyfileSerializer.serializeWalletAccount);

                const nextDerivationIndex: number | null =
                    wallet.getNextDerivationIndex();

                const payload:
                    | IKeyfileWalletAccount[]
                    | IKeyfileWalletAccounts =
                    nextDerivationIndex === null
                        ? accounts
                        : {
                              accounts,
                              nextDerivationIndex: Math.max(
                                  nextDerivationIndex,
                                  persistedNextDerivationIndex ??
                                      nextDerivationIndex,
                              ),
                          };

                return {
                    walletType: wallet.getType(),
                    encryptedPrivateData: wallet
                        .getSigner()
                        .getEncryptedSecret(),
                    encryptedAccounts: await CryptoService.encryptWithPassword(
                        JSON.stringify(payload),
                        passwordProvider.getSecret().password,
                    ),
                };
            },
        );
    };
}
