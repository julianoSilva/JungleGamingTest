import { DomainError } from '../../../shared/domain/domain-error';
import { Money } from '../../../shared/domain/money';
import { WalletLedgerEntry, type LedgerDirection } from './wallet-ledger-entry';

export interface WalletState {
  id: string; playerId: string; currency: string; balance: Money;
  version: number; createdAt: Date; updatedAt: Date;
}
export interface WalletMovement { entryId: string; transactionId: string; money: Money; at: Date }

export class Wallet {
  private constructor(private state: WalletState) {}
  static open(props: { id: string; playerId: string; initialBalance: Money; at: Date }): Wallet {
    if (props.initialBalance.isNegative()) throw new DomainError('INVALID_MONEY', 'Opening balance cannot be negative');
    return Wallet.rehydrate({ ...props, currency: props.initialBalance.currency, balance: props.initialBalance,
      version: 1, createdAt: props.at, updatedAt: props.at });
  }
  static rehydrate(state: WalletState): Wallet {
    return new Wallet({ ...state, createdAt: new Date(state.createdAt), updatedAt: new Date(state.updatedAt) });
  }
  get id() { return this.state.id; }
  get playerId() { return this.state.playerId; }
  get currency() { return this.state.currency; }
  get balance() { return this.state.balance; }
  get version() { return this.state.version; }
  get createdAt() { return new Date(this.state.createdAt); }
  get updatedAt() { return new Date(this.state.updatedAt); }
  debit(movement: WalletMovement, reversal = false): WalletLedgerEntry {
    return this.move('DEBIT', movement, reversal);
  }
  credit(movement: WalletMovement): WalletLedgerEntry { return this.move('CREDIT', movement, false); }
  private move(direction: LedgerDirection, movement: WalletMovement, reversal: boolean): WalletLedgerEntry {
    const { money, at } = movement;
    if (money.currency !== this.currency) throw new DomainError('CURRENCY_MISMATCH', 'Wallet currency must match');
    if (!money.isPositive()) throw new DomainError('INVALID_MONEY', 'Movement must be positive');
    const balanceAfter = direction === 'CREDIT' ? this.balance.add(money) : this.balance.subtract(money);
    if (balanceAfter.isNegative()) {
      throw new DomainError(reversal ? 'REVERSAL_INSUFFICIENT_FUNDS' : 'INSUFFICIENT_FUNDS', 'Movement would make balance negative');
    }
    const entry = WalletLedgerEntry.create({ id: movement.entryId, walletId: this.id,
      transactionId: movement.transactionId, direction, money, balanceBefore: this.balance, balanceAfter, createdAt: at });
    this.state = { ...this.state, balance: balanceAfter, version: this.version + 1, updatedAt: new Date(at) };
    return entry;
  }
}
