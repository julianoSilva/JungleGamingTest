import assert from 'node:assert/strict';
import { amount, cents, StressContext, until, type Result, type Wallet } from './context';
import { mixedWorkload } from './workload';

export const financial: Record<number, (ctx: StressContext) => Promise<unknown>> = {
  1: async c => {
    const wallets = await c.work(c.batch, () => c.open());
    for (const wallet of wallets) { assert.equal(await c.count('wager_transactions', wallet), 1); assert.equal(await c.count('wallet_ledger_entries', wallet), 1); assert.equal(await c.count('outbox_messages', wallet), 2); }
    return { wallets: wallets.length, openingEffectsPerWallet: 1 };
  },
  2: async c => {
    const playerId = crypto.randomUUID();
    const responses = await c.work(c.batch, () => c.request<Wallet>('/wallets', { playerId, initialBalance: { amount: '100.00', currency: 'BRL' } }));
    assert.equal(responses.filter(x => x.status === 201).length, 1); assert.equal(responses.filter(x => x.status === 409).length, c.batch - 1);
    const wallet = responses.find(x => x.status === 201)!.body; assert.equal(await c.count('wallet_ledger_entries', wallet), 1); assert.equal(await c.count('outbox_messages', wallet), 2);
    return { attempts: responses.length, created: 1, conflicts: responses.length - 1 };
  },
  3: async c => {
    const wallets = await c.work(c.batch, () => c.open('0.00'));
    for (const wallet of wallets) { assert.equal((await c.currentWallet(wallet)).balance.amount, '0.00'); for (const table of ['wager_transactions', 'wallet_ledger_entries', 'outbox_messages'] as const) assert.equal(await c.count(table, wallet), 0); }
    return { zeroWallets: wallets.length };
  },
  4: async c => {
    const wallet = await c.open();
    for (let i = 0; i < c.batch; i++) { await c.submit(c.wager(wallet, 'BET', '0.01')); await c.submit(c.wager(wallet, 'WIN', '0.01')); }
    await c.reconcile(wallet, '100.00'); assert.equal((await c.currentWallet(wallet)).version, 1 + c.batch * 2);
    return { centMovements: c.batch * 2, balance: '100.00' };
  },
  5: async c => {
    const wallet = await c.open('999999999999999999.98'); await c.submit(c.wager(wallet, 'WIN', '0.01'));
    const result = await c.submit(c.wager(wallet, 'WIN', '0.01')); assert.equal(result.status, 'REJECTED'); assert.equal(result.failureCode, 'BALANCE_LIMIT_EXCEEDED');
    await c.reconcile(wallet, '999999999999999999.99'); assert.equal(await c.count('wallet_ledger_entries', wallet), 2);
    const invalid = await c.request('/wallets', { playerId: crypto.randomUUID(), initialBalance: { amount: '1000000000000000000.00', currency: 'BRL' } }); assert.equal(invalid.status, 400);
    return { maximum: '999999999999999999.99', overflowRejected: true };
  },
  6: async c => {
    const wallet = await c.open(); const valid = c.wager(wallet, 'WIN');
    const bad = [{ ...valid, walletId: 'invalid' }, { ...valid, providerId: '__internal__' }, ...['-1', 'NaN', 'Infinity', '1e3', '', '1.001'].map(amount => ({ ...valid, money: { amount, currency: 'BRL' } })),
      { ...valid, money: { amount: 1, currency: 'BRL' } }, { ...valid, money: { amount: '1.00', currency: 'USD' } }, { ...valid, extra: true }, { ...valid, kind: 'OPENING' }];
    await c.work(c.batch, async i => { if (i % 2) assert.equal((await c.submit(c.wager(wallet, 'WIN'))).status, 'PROCESSED');
        else assert.equal((await c.request('/wagering/transactions', bad[i % bad.length], { 'Idempotency-Key': c.id('invalid') })).status, bad[i % bad.length]!.providerId === '__internal__' ? 403 : 400); });
      for (const body of bad) assert.equal((await c.request('/wagering/transactions', body, { 'Idempotency-Key': c.id('invalid') })).status, body.providerId === '__internal__' ? 403 : 400);
    assert.equal((await c.request('/wagering/transactions', valid)).status, 400);
    assert.equal((await c.request(`/wallets/${wallet.id}/ledger?limit=0`)).status, 400);
    await c.reconcile(wallet, amount(10_000n + BigInt(Math.floor(c.batch / 2)))); return { invalidVectors: bad.length + 2, mixedRequests: c.batch };
  },
  7: async c => {
    const wallet = await c.open(); const body = c.wager(wallet, 'BET', '20.00');
    const results = await c.work(c.batch * 2, () => c.submit(body)); assert.equal(results.filter(x => !x.idempotentReplay).length, 1); assert.equal(new Set(results.map(x => x.transactionId)).size, 1);
    assert.equal(await c.count('wallet_ledger_entries', wallet), 2); await c.reconcile(wallet, '80.00'); return { duplicateRequests: results.length, financialEffects: 1 };
  },
  8: async c => {
    const wallet = await c.open(); const body = c.wager(wallet, 'BET', '20.00');
    const ids: string[] = []; await c.work(c.batch, async i => { if (i % 2) ids.push(await c.send(body, crypto.randomUUID(), c.id('group'))); else await c.submit(body); });
    await until(async () => (await c.sql.query('SELECT count(*) FROM wagering.inbox_messages WHERE message_id=ANY($1::text[]) AND processed_at IS NOT NULL', [ids])).rows[0]!.count === String(ids.length), 'cross-transport inbox completion');
    assert.equal(await c.count('wallet_ledger_entries', wallet), 2); assert.equal(await c.count('outbox_messages', wallet), 4); await c.reconcile(wallet, '80.00'); return { submissions: c.batch, inboxDeliveries: ids.length, effects: 1 };
  },
  9: async c => {
    const wallet = await c.open(); const body = c.wager(wallet, 'BET', '20.00');
    const responses = await c.work(c.batch, i => c.attempt({ ...body, gameId: i % 2 ? 'game-a' : 'game-b' }));
    assert.ok(responses.some(x => x.status === 200)); assert.ok(responses.some(x => x.status === 409));
    for (const result of responses.filter(x => x.status === 409)) assert.equal(result.body.code, 'IDEMPOTENCY_CONFLICT');
    assert.equal(await c.count('wallet_ledger_entries', wallet), 2); await c.reconcile(wallet, '80.00'); return { conflicts: responses.filter(x => x.status === 409).length };
  },
  10: async c => {
    const wallet = await c.open(); const body = c.wager(wallet, 'BET', '20.00');
    const results = await c.work(c.batch, () => c.attempt(body, c.id('key'))); assert.equal(results.filter(x => x.status === 200).length, 1);
    assert.ok(results.filter(x => x.status === 409).every(x => x.body.code === 'EXTERNAL_TRANSACTION_CONFLICT'));
    assert.equal(await c.count('wallet_ledger_entries', wallet), 2); await c.reconcile(wallet, '80.00'); return { competingKeys: results.length, effects: 1 };
  },
  11: async c => {
    const wallet = await c.open(); const results = await c.work(c.batch, () => c.submit(c.wager(wallet, 'BET', '80.00')));
    assert.equal(results.filter(x => x.status === 'PROCESSED').length, 1); assert.ok(results.filter(x => x.status === 'REJECTED').every(x => x.failureCode === 'INSUFFICIENT_FUNDS'));
    await c.reconcile(wallet, '20.00'); assert.equal(await c.count('wallet_ledger_entries', wallet), 2); return { competitors: results.length, processed: 1 };
  },
  12: async c => {
    const locked = await c.open(); const free = await c.work(Math.min(c.batch, 20), () => c.open());
    await c.sql.query('BEGIN'); await c.sql.query('SELECT id FROM wagering.wallets WHERE id=$1 FOR UPDATE', [locked.id]);
    const blocked = c.submit(c.wager(locked)); blocked.catch(() => {});
    try { await c.work(free.length, async i => assert.equal((await c.submit(c.wager(free[i]!))).status, 'PROCESSED'));
      await c.sql.query('SELECT pg_stat_clear_snapshot()'); assert.ok((await c.sql.query("SELECT count(*) FROM pg_stat_activity WHERE application_name='wager-processor' AND wait_event_type='Lock'")).rows[0]!.count !== '0'); }
    finally { await c.sql.query('ROLLBACK'); }
    assert.equal((await blocked).status, 'PROCESSED'); return { independentlyCompletedWallets: free.length };
  },
  13: async c => mixedWorkload(c, { count: c.batch * 2, queued: true }),
  14: async c => {
    const wallet = await c.open(); const before = await c.currentWallet(wallet);
    const results = await c.work(c.batch, () => c.submit(c.wager(wallet, 'LOSS', '0.00'))); assert.ok(results.every(x => x.status === 'PROCESSED'));
    assert.deepEqual(await c.currentWallet(wallet), before); assert.equal(await c.count('wallet_ledger_entries', wallet), 1);
    assert.equal(await c.count('outbox_messages', wallet), c.batch + 2); return { lossOutcomes: c.batch, balanceChanged: false };
  },
  15: async c => {
    const wallet = await c.open(); const bet = c.wager(wallet, 'BET', '20.00'); await c.submit(bet);
    const results = await c.work(c.batch, () => c.submit(c.wager(wallet, 'REFUND', '20.00', bet.externalTransactionId)));
    assert.equal(results.filter(x => x.status === 'PROCESSED').length, 1); assert.ok(results.filter(x => x.status === 'REJECTED').every(x => x.failureCode === 'ALREADY_REVERSED'));
    await c.reconcile(wallet, '100.00'); assert.equal(await c.count('wallet_ledger_entries', wallet), 3); return { refundCompetitors: results.length, refundedOnce: true };
  },
  16: async c => {
    for (const kind of ['BET', 'WIN', 'REFUND']) {
      const wallet = await c.open(); let target = c.wager(wallet, kind, '10.00');
      if (kind === 'REFUND') { const bet = c.wager(wallet, 'BET', '10.00'); await c.submit(bet); target = c.wager(wallet, kind, '10.00', bet.externalTransactionId); }
      const first = await c.submit(target);
      const results = await c.work(Math.min(c.batch, 20), () => c.submit(c.wager(wallet, 'ROLLBACK', '10.00', target.externalTransactionId)));
      assert.equal(results.filter(x => x.status === 'PROCESSED').length, 1);
      await c.reconcile(wallet, amount(cents(first.balance.amount) + (kind === 'BET' ? 1000n : -1000n)));
    }
    return { reversedKinds: ['BET', 'WIN', 'REFUND'], atMostOnePerKind: true };
  },
  17: async c => {
    const wallet = await c.open(); const other = await c.open(); const bet = c.wager(wallet, 'BET', '10.00'); await c.submit(bet);
    const reversal = c.wager(wallet, 'REFUND', '10.00', bet.externalTransactionId);
    const invalid = [{ ...reversal, providerId: 'other-provider' }, { ...reversal, playerId: other.playerId }, { ...reversal, walletId: other.id, playerId: other.playerId },
      { ...reversal, roundId: 'other-round' }, { ...reversal, money: { amount: '9.00', currency: 'BRL' } }];
    for (const body of invalid) {
      const request = { ...body, externalTransactionId: c.id('mismatch') }; const response = await c.attempt(request);
      if (response.status === 400) { assert.equal(response.body.code, 'INVALID_INPUT'); continue; }
      assert.ok([202, 422].includes(response.status)); const result = response.body; assert.ok(['REJECTED', 'PENDING_REFERENCE'].includes(result.status));
      if (result.status === 'PENDING_REFERENCE') {
        await c.sql.query("UPDATE wagering.wager_transactions SET reference_expires_at=clock_timestamp()-interval '1 second',next_attempt_at=NULL WHERE id=$1", [result.transactionId]);
        c.clockAdjustments.push(`ST-17 expires unresolved provider identity ${result.transactionId}`);
        await c.terminal(request, 'REJECTED');
      }
    }
    const wrongCurrency = await c.request('/wagering/transactions', { ...reversal, money: { amount: '10.00', currency: 'USD' } }, { 'Idempotency-Key': c.id('currency') }); assert.equal(wrongCurrency.status, 400);
    await c.reconcile(wallet, '90.00'); await c.reconcile(other, '100.00'); return { referenceMismatchVectors: invalid.length + 1, financialEffects: 0 };
  },
  18: async c => {
    const wallet = await c.open('0.00'); const win = c.wager(wallet, 'WIN', '80.00'); await c.submit(win);
    const results = await Promise.all([c.submit(c.wager(wallet, 'BET', '80.00')), c.submit(c.wager(wallet, 'ROLLBACK', '80.00', win.externalTransactionId))]);
    assert.equal(results.filter(x => x.status === 'PROCESSED').length, 1);
    const rejected = results.find(x => x.status === 'REJECTED')!; assert.ok(['INSUFFICIENT_FUNDS', 'REVERSAL_INSUFFICIENT_FUNDS'].includes(rejected.failureCode!));
    await c.reconcile(wallet, '0.00'); return { processed: 1, rejectionCode: rejected.failureCode };
  },
};
