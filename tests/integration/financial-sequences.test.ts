import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { MikroORM } from '@mikro-orm/postgresql';
import { createTestDatabase } from './test-database';
import { createOrm } from '../../src/shared/infrastructure/persistence/orm';
import { WalletService } from '../../src/modules/wallets/application/wallet-service';
import { PostgresWalletStore } from '../../src/modules/wallets/infrastructure/postgres-wallet-store';
import { ProcessWager } from '../../src/modules/wagering/application/process-wager';
import { PostgresWagerProcessingStore } from '../../src/modules/wagering/infrastructure/postgres-wager-processing-store';

// Independent integer-cent oracle: no production Money or decision helpers are used.
const amount = (cents: bigint) => `${cents / 100n}.${String(cents % 100n).padStart(2, '0')}`;
describe.skipIf(!process.env.TEST_DATABASE_URL)('Seeded financial sequences against an independent model', () => {
  let fixture: Awaited<ReturnType<typeof createTestDatabase>>; let orm: MikroORM;
  beforeAll(async () => { fixture = await createTestDatabase(); orm = await createOrm(fixture.url); }, 30_000);
  afterAll(async () => { try { await orm?.close(true); } finally { await fixture?.dispose(); } });
  for (const seed of [7, 2026, 0xdeadbeef]) test(`mixed operations, historical replays and conflicts (seed ${seed})`, async () => {
    let state = seed >>> 0;
    const random = (limit: number) => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state % limit; };
    const wallet = await new WalletService(new PostgresWalletStore(orm)).create(crypto.randomUUID(), { amount: '10.00', currency: 'BRL' });
    const processor = new ProcessWager(new PostgresWagerProcessingStore(orm));
    let expectedBalance = 1000n; let version = 1;
    type Operation = { kind: string; cents: bigint; direction: 'CREDIT' | 'DEBIT'; externalId: string; id: string };
    const processed: Operation[] = []; const reversed = new Set<string>();
    const history: { request: unknown; key: string; result: Awaited<ReturnType<ProcessWager['execute']>> }[] = [];
    const expectedLedger = [{ direction: 'CREDIT', amount: '10.00', balance_before: '0.00', balance_after: '10.00' }];
    for (let index = 0; index < 75; index++) {
      let kind = ['BET', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK'][random(5)]!;
      const targets = processed.filter(x => kind === 'REFUND' ? x.kind === 'BET' : ['BET', 'WIN', 'REFUND'].includes(x.kind));
      const reference = targets.length ? targets[random(targets.length)] : undefined;
      if (['REFUND', 'ROLLBACK'].includes(kind) && !reference) kind = 'BET';
      const usesReference = ['REFUND', 'ROLLBACK'].includes(kind);
      const cents = kind === 'LOSS' ? 0n : usesReference ? reference!.cents : BigInt(1 + random(2000));
      const direction = kind === 'BET' || (kind === 'ROLLBACK' && reference!.direction === 'CREDIT') ? 'DEBIT' : 'CREDIT';
      const reversalKey = `${kind}:${reference?.id}`;
      const failureCode = usesReference && reversed.has(reversalKey) ? 'ALREADY_REVERSED' : direction === 'DEBIT' && cents > expectedBalance
        ? kind === 'ROLLBACK' ? 'REVERSAL_INSUFFICIENT_FUNDS' : 'INSUFFICIENT_FUNDS' : undefined;
      const before = expectedBalance;
      if (!failureCode && cents > 0n) { expectedBalance += direction === 'CREDIT' ? cents : -cents; version++; }
      const externalId = crypto.randomUUID();
      const request = { providerId: 'sequence', externalTransactionId: externalId, playerId: wallet.playerId, walletId: wallet.id,
        roundId: 'round', gameId: 'game', kind, money: { amount: amount(cents), currency: 'BRL' },
        ...(usesReference ? { referenceExternalTransactionId: reference!.externalId } : {}) };
      const result = await processor.execute(request, externalId, { correlationId: wallet.id });
      history.push({ request, key: externalId, result });
      expect(result.status).toBe(failureCode ? 'REJECTED' : 'PROCESSED');
      expect(result.balance.amount).toBe(amount(expectedBalance));
      if (failureCode) expect(result).toHaveProperty('failureCode', failureCode);
      else {
        processed.push({ kind, cents, direction, externalId, id: result.transactionId });
        if (usesReference) reversed.add(reversalKey);
        if (cents > 0n) expectedLedger.push({ direction, amount: amount(cents), balance_before: amount(before), balance_after: amount(expectedBalance) });
      }
      if (index % 7 === 0) {
        expect(await processor.execute(request, externalId, { correlationId: 'replay' })).toEqual({ ...result, idempotentReplay: true });
        await expect(processor.execute({ ...request, gameId: 'changed' }, externalId, { correlationId: 'conflict' })).rejects.toHaveProperty('code', 'IDEMPOTENCY_CONFLICT');
      }
      const events = await fixture.client.query(`SELECT event_type FROM wagering.outbox_messages WHERE payload->'data'->>'transactionId'=$1 ORDER BY event_type`, [result.transactionId]);
      expect(events.rows.map(x => x.event_type)).toEqual(failureCode ? ['WagerTransactionRejected'] : cents === 0n ? ['WagerTransactionProcessed'] : ['WagerTransactionProcessed', 'WalletBalanceChanged']);
    }
    const ledger = await fixture.client.query(`SELECT direction,amount,balance_before,balance_after FROM wagering.wallet_ledger_entries WHERE wallet_id=$1`, [wallet.id]);
    expect(ledger.rows.map(x => JSON.stringify(x)).sort()).toEqual(expectedLedger.map(x => JSON.stringify(x)).sort());
    const persisted = await fixture.client.query('SELECT balance,version FROM wagering.wallets WHERE id=$1', [wallet.id]);
    expect(persisted.rows[0]).toEqual({ balance: amount(expectedBalance), version });
    expect((await fixture.client.query('SELECT count(*) FROM wagering.wager_transactions WHERE wallet_id=$1', [wallet.id])).rows[0].count).toBe('76');
    // Reopen the ORM and replay every historical outcome after all later movements.
    const reopened = await createOrm(fixture.url);
    const beforeEvents = (await fixture.client.query('SELECT id,payload FROM wagering.outbox_messages WHERE aggregate_id=$1 ORDER BY id', [wallet.id])).rows;
    try {
      const restarted = new ProcessWager(new PostgresWagerProcessingStore(reopened));
      for (const saved of history) expect(await restarted.execute(saved.request, saved.key, { correlationId: 'after-restart' })).toEqual({ ...saved.result, idempotentReplay: true });
    } finally { await reopened.close(true); }
    expect((await fixture.client.query('SELECT balance,version FROM wagering.wallets WHERE id=$1', [wallet.id])).rows[0]).toEqual({ balance: amount(expectedBalance), version });
    expect((await fixture.client.query('SELECT id,payload FROM wagering.outbox_messages WHERE aggregate_id=$1 ORDER BY id', [wallet.id])).rows).toEqual(beforeEvents);
    expect((await fixture.client.query('SELECT count(*) FROM wagering.wallet_ledger_entries WHERE wallet_id=$1', [wallet.id])).rows[0].count).toBe(String(expectedLedger.length));
  }, 30_000);
});
