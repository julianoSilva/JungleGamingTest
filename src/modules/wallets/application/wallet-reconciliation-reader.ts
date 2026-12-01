export interface WalletReconciliationSnapshot {
  walletId: string;
  currency: string;
  storedBalance: string;
  calculatedBalance: string;
  difference: string;
  checkedEntries: string;
}

export interface WalletReconciliationReader {
  read(walletId: string): Promise<WalletReconciliationSnapshot | null>;
}
