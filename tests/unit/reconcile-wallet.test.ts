import { expect, test } from 'bun:test';
import { ReconcileWallet } from '../../src/modules/wallets/application/reconcile-wallet';
import type { WalletReconciliationSnapshot } from '../../src/modules/wallets/application/wallet-reconciliation-reader';

const snapshot: WalletReconciliationSnapshot = { walletId: 'wallet', currency: 'BRL', storedBalance: '100.00',
  calculatedBalance: '100.00', difference: '0.00', checkedEntries: '1' };
test('reconciliation reports a missing wallet instead of inventing an empty balance', async () => {
  await expect(new ReconcileWallet({ read: async () => null }).execute('wallet')).rejects.toHaveProperty('code', 'WALLET_NOT_FOUND');
});
test('diagnostic amounts retain signed precision outside normal wallet limits', async () => {
  const result = await new ReconcileWallet({ read: async () => ({ ...snapshot, calculatedBalance: '-999999999999999999.99', difference: '1000000000000000099.99' }) }).execute('wallet');
  expect(result).toEqual({ walletId: 'wallet', storedBalance: { amount: '100.00', currency: 'BRL' },
    calculatedBalance: { amount: '-999999999999999999.99', currency: 'BRL' }, difference: { amount: '1000000000000000099.99', currency: 'BRL' },
    consistent: false, checkedEntries: 1 });
});
test.each([
  { checkedEntries: '9007199254740992' }, { checkedEntries: '-1' }, { checkedEntries: '1.1' },
  { storedBalance: '1e2' }, { difference: '-0.00' }, { calculatedBalance: 'NaN' }, { difference: '0.001' },
  { walletId: 'another-wallet' }, { currency: 'invalid' },
])('invalid diagnostic storage values fail closed %#', async invalid => {
  await expect(new ReconcileWallet({ read: async () => ({ ...snapshot, ...invalid }) }).execute('wallet')).rejects.toHaveProperty('code', 'STORAGE_FAILURE');
});
