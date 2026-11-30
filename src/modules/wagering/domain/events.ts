import { IntegrationEvent, type IntegrationEventProps } from '../../../shared/domain/integration-event';
import type { MoneyProps } from '../../../shared/domain/money';
import type { FailureCode } from '../../../shared/domain/domain-error';
import type { LedgerDirection } from '../../wallets/domain/wallet-ledger-entry';

interface TransactionData { transactionId: string; walletId: string; providerId: string }
interface ProcessedData extends TransactionData { balance: MoneyProps }
interface RejectedData extends TransactionData { failureCode: FailureCode }
interface PendingData extends TransactionData { referenceExternalTransactionId: string }
interface BalanceData {
  walletId: string; transactionId: string; direction: LedgerDirection; money: MoneyProps;
  balanceBefore: MoneyProps; balanceAfter: MoneyProps; walletVersion: number;
}
export class WagerTransactionProcessed extends IntegrationEvent<ProcessedData> {
  readonly eventType = 'WagerTransactionProcessed'; readonly version = 1;
  static create(props: IntegrationEventProps<ProcessedData>) { return new WagerTransactionProcessed(props); }
}
export class WagerTransactionRejected extends IntegrationEvent<RejectedData> {
  readonly eventType = 'WagerTransactionRejected'; readonly version = 1;
  static create(props: IntegrationEventProps<RejectedData>) { return new WagerTransactionRejected(props); }
}
export class WagerTransactionPendingReference extends IntegrationEvent<PendingData> {
  readonly eventType = 'WagerTransactionPendingReference'; readonly version = 1;
  static create(props: IntegrationEventProps<PendingData>) { return new WagerTransactionPendingReference(props); }
}
export class WalletBalanceChanged extends IntegrationEvent<BalanceData> {
  readonly eventType = 'WalletBalanceChanged'; readonly version = 1;
  static create(props: IntegrationEventProps<BalanceData>) { return new WalletBalanceChanged(props); }
}
