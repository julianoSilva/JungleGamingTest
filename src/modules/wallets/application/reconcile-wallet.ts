import { ApplicationError } from '../../../shared/application/application-error';
import type { WalletReconciliationReader } from './wallet-reconciliation-reader';

export class ReconcileWallet {
  constructor(private readonly reader: WalletReconciliationReader) {}

  async execute(walletId: string) {
    const snapshot = await this.reader.read(walletId);
    if (!snapshot) throw new ApplicationError('WALLET_NOT_FOUND', 'Wallet not found');
    const amounts = [snapshot.storedBalance, snapshot.calculatedBalance, snapshot.difference];
    if (snapshot.walletId !== walletId || !/^[A-Z]{3}$/.test(snapshot.currency) ||
      amounts.some(amount => !/^-?(0|[1-9]\d*)\.\d{2}$/.test(amount) || amount === '-0.00') ||
      !/^(0|[1-9]\d*)$/.test(snapshot.checkedEntries) || BigInt(snapshot.checkedEntries) > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new ApplicationError('STORAGE_FAILURE', 'Invalid reconciliation snapshot');
    }
    const money = (amount: string) => ({ amount, currency: snapshot.currency });
    return { walletId: snapshot.walletId, storedBalance: money(snapshot.storedBalance),
      calculatedBalance: money(snapshot.calculatedBalance), difference: money(snapshot.difference),
      consistent: snapshot.difference === '0.00', checkedEntries: Number(snapshot.checkedEntries) };
  }
}
