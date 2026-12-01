import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import type { MikroORM } from '@mikro-orm/postgresql';
import { createTestDatabase } from '../integration/test-database';
import { createOrm } from '../../src/shared/infrastructure/persistence/orm';
import { WalletService } from '../../src/modules/wallets/application/wallet-service';
import { PostgresWalletStore } from '../../src/modules/wallets/infrastructure/postgres-wallet-store';
import { ProcessingProcess } from './processing-process';
import type { WorkItem, WorkResult } from './fixtures/protocol';

describe.skipIf(!process.env.TEST_DATABASE_URL)('Three-process PostgreSQL concurrency acceptance', () => {
  let fixture: Awaited<ReturnType<typeof createTestDatabase>>;
  let orm: MikroORM;
  let wallets: WalletService;
  let children: ProcessingProcess[] = [];
  async function startChildren() {
    children = Array.from({ length: 3 }, () => new ProcessingProcess(fixture.url));
    const ready = await Promise.all(children.map((child) => child.ready));
    expect(new Set(ready.map((child) => child.pid)).size).toBe(3);
    expect(new Set(ready.map((child) => child.databasePid)).size).toBe(3);
    expect(ready.every((child) => child.pid !== process.pid)).toBe(true);
  }
  beforeAll(async () => {
    fixture = await createTestDatabase(); orm = await createOrm(fixture.url);
    wallets = new WalletService(new PostgresWalletStore(orm)); await startChildren();
  }, 30_000);
  afterAll(async () => {
    try { await Promise.all(children.map((child) => child.stop())); }
    finally { try { await orm?.close(true); } finally { await fixture?.dispose(); } }
  }, 20_000);
  afterEach(async () => {
    // Audit every wallet, including wallets created by previous scenarios in this isolated database.
    const audit = await fixture.client.query(`SELECT w.id FROM wagering.wallets w WHERE balance < 0 OR balance <>
      (SELECT COALESCE(sum(CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END),0)
       FROM wagering.wallet_ledger_entries l WHERE l.wallet_id=w.id)`);
    expect(audit.rows).toEqual([]);
    const transactions = await fixture.client.query(`SELECT t.id FROM wagering.wager_transactions t
      LEFT JOIN wagering.wallet_ledger_entries l ON l.transaction_id=t.id AND l.wallet_id=t.wallet_id
      GROUP BY t.id HAVING count(l.id) <> CASE WHEN t.status='PROCESSED' AND t.kind<>'LOSS' THEN 1 ELSE 0 END`);
    expect(transactions.rows).toEqual([]);
  });
  const open = () => wallets.create(crypto.randomUUID(), { amount: '100.00', currency: 'BRL' });
  type TestWallet = Awaited<ReturnType<typeof open>>;
  function item(wallet: TestWallet, kind: WorkItem['input']['kind'] = 'BET', amount = '20.00'): WorkItem {
    const externalTransactionId = crypto.randomUUID();
    return { key: `provider-a:${externalTransactionId}`, input: { providerId: 'provider-a', externalTransactionId,
      playerId: wallet.playerId, walletId: wallet.id, roundId: 'round', gameId: 'game', kind, money: { amount, currency: 'BRL' } } };
  }
  async function state(walletId: string) {
    return (await fixture.client.query(`SELECT w.balance,w.version,
      (SELECT count(*) FROM wagering.wallet_ledger_entries WHERE wallet_id=w.id AND direction='DEBIT') AS debits,
      (SELECT count(*) FROM wagering.wallet_ledger_entries WHERE wallet_id=w.id) AS ledger,
      (SELECT count(*) FROM wagering.wager_transactions WHERE wallet_id=w.id) AS transactions,
      (SELECT array_agg(id ORDER BY id) FROM wagering.outbox_messages WHERE aggregate_id=w.id) AS events
      FROM wagering.wallets w WHERE w.id=$1`, [walletId])).rows[0];
  }
  async function batch(items: WorkItem[], gateWallets: string[] = []): Promise<WorkResult[]> {
    const batchId = crypto.randomUUID();
    const groups = children.map((_, index) => items.filter((_, position) => position % 3 === index));
    const armed = await Promise.all(children.map((child, index) => child.prepare(batchId, groups[index]!)));
    expect(armed.every((reply) => reply.type === 'armed')).toBe(true);
    if (gateWallets.length) {
      await fixture.client.query('BEGIN');
      await fixture.client.query('SELECT id FROM wagering.wallets WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', [gateWallets]);
    }
    const completed = Promise.all(children.map((child) => child.release(batchId)));
    let barrierError: unknown;
    try {
      if (gateWallets.length) {
        const backendIds = (await Promise.all(children.map((child) => child.ready))).map((child) => child.databasePid);
        let allBlocked = false; const deadline = Date.now() + 1500;
        while (Date.now() < deadline) {
          // PostgreSQL caches statistics snapshots within the holder's SQL transaction.
          await fixture.client.query('SELECT pg_stat_clear_snapshot()');
          const waits = await fixture.client.query(`SELECT pid FROM pg_stat_activity WHERE pid=ANY($1::integer[])
            AND application_name='wager-processor' AND wait_event_type='Lock'`, [backendIds]);
          if (waits.rowCount === 3) { allBlocked = true; break; }
          await Bun.sleep(10);
        }
        expect(allBlocked).toBe(true); // Prove all three processes reached real database contention.
      }
    } catch (error) { barrierError = error; }
    finally { if (gateWallets.length) await fixture.client.query('ROLLBACK'); }
    const replies = await completed;
    if (barrierError) throw barrierError;
    return replies.flatMap((reply) => {
      if (reply.type !== 'completed') throw new Error(`Unexpected child reply: ${reply.type}`);
      return reply.results;
    });
  }
  function successful(results: WorkResult[]) {
    const errors = results.filter((result) => !result.ok);
    expect(errors).toEqual([]);
    return results.map((result) => { if (!result.ok) throw new Error(result.code); return result.response; });
  }

  test('50 simultaneously submitted copies across three processes cause exactly one debit and event set', async () => {
    const wallet = await open(); const bet = item(wallet);
    const responses = successful(await batch(Array.from({ length: 50 }, () => bet), [wallet.id]));
    expect(responses).toHaveLength(50);
    expect(responses.filter((result) => !result.idempotentReplay)).toHaveLength(1);
    expect(responses.filter((result) => result.idempotentReplay)).toHaveLength(49);
    expect(new Set(responses.map((result) => result.transactionId)).size).toBe(1);
    expect(responses.every((result) => result.status === 'PROCESSED' && result.balance.amount === '80.00')).toBe(true);
    const stored = await state(wallet.id);
    expect(stored).toMatchObject({ balance: '80.00', version: 2, debits: '1', ledger: '2', transactions: '2' });
    expect(stored.events).toHaveLength(4); // Opening + wager, two events each.
  }, 25_000);
  test('two 80 BRL bets against 100 BRL yield one processed bet, one rejection, and 20 BRL', async () => {
    const wallet = await open();
    // A zero-value LOSS keeps the third process active on the same wallet without moving funds.
    const responses = successful(await batch([item(wallet, 'BET', '80.00'), item(wallet, 'BET', '80.00'), item(wallet, 'LOSS', '0.00')], [wallet.id]));
    const bets = responses.slice(0, 2);
    expect(bets.filter((result) => result.status === 'PROCESSED')).toHaveLength(1);
    expect(bets.find((result) => result.status === 'REJECTED')).toHaveProperty('failureCode', 'INSUFFICIENT_FUNDS');
    expect(responses[2]!.status).toBe('PROCESSED');
    expect(await state(wallet.id)).toMatchObject({ balance: '20.00', version: 2, debits: '1', ledger: '2', transactions: '4' });
  }, 25_000);
  test('independent wallets process concurrently without lost updates or a global wallet lock', async () => {
    const group = await Promise.all([open(), open(), open()]);
    const work = Array.from({ length: 10 }, () => group.map((wallet) => item(wallet, 'BET', '1.00'))).flat();
    const responses = successful(await batch(work, group.map((wallet) => wallet.id)));
    expect(responses).toHaveLength(30); expect(responses.every((response) => !response.idempotentReplay)).toBe(true);
    for (const wallet of group) expect(await state(wallet.id)).toMatchObject({ balance: '90.00', version: 11, debits: '10', ledger: '11', transactions: '11' });
  }, 25_000);
  test('one blocked wallet does not hold up the other two independent processes', async () => {
    const group = await Promise.all([open(), open(), open()]); const batchId = crypto.randomUUID();
    await Promise.all(children.map((child, index) => child.prepare(batchId, [item(group[index]!)])));
    await fixture.client.query('BEGIN');
    await fixture.client.query('SELECT id FROM wagering.wallets WHERE id=$1 FOR UPDATE', [group[0]!.id]);
    const pending = children.map((child) => child.release(batchId));
    const completed = Promise.all(pending);
    try {
      const otherReplies = await Promise.all(pending.slice(1));
      expect(otherReplies.every((reply) => reply.type === 'completed' && reply.results.every((result) => result.ok))).toBe(true);
      const first = await children[0]!.ready;
      await fixture.client.query('SELECT pg_stat_clear_snapshot()');
      const blocked = await fixture.client.query("SELECT pid FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock'", [first.databasePid]);
      expect(blocked.rowCount).toBe(1); // Others finished while the first process still waited for its wallet.
    } finally { await fixture.client.query('ROLLBACK'); await completed; }
    for (const wallet of group) expect(await state(wallet.id)).toMatchObject({ balance: '80.00', debits: '1', ledger: '2' });
  }, 25_000);
  test('concurrent changed-payload requests sharing a key produce one effect and precise conflicts', async () => {
    const wallet = await open(); const original = item(wallet);
    const work = ['20.00', '30.00', '40.00'].map((amount) => ({ ...original, input: { ...original.input, money: { amount, currency: 'BRL' } } }));
    const results = await batch(work, [wallet.id]);
    const winners = results.filter((result) => result.ok);
    expect(winners).toHaveLength(1);
    expect(results.filter((result) => !result.ok)).toEqual([{ ok: false, code: 'IDEMPOTENCY_CONFLICT' }, { ok: false, code: 'IDEMPOTENCY_CONFLICT' }]);
    const winner = winners[0]!; if (!winner.ok) throw new Error('No winner');
    expect(await state(wallet.id)).toMatchObject({ balance: winner.response.balance.amount, version: 2, debits: '1', ledger: '2', transactions: '2' });
  }, 25_000);
  test('restarting all three processes preserves the original replay balance after later transactions', async () => {
    const wallet = await open(); const bet = item(wallet);
    const [original] = successful(await batch([bet]));
    successful(await batch([item(wallet, 'WIN', '50.00')]));
    const before = await state(wallet.id); expect(before.balance).toBe('130.00');
    await Promise.all(children.map((child) => child.stop())); await startChildren();
    const replays = successful(await batch([bet, bet, bet]));
    expect(replays).toEqual(Array.from({ length: 3 }, () => ({ ...original!, idempotentReplay: true })));
    expect(replays.every((response) => response.balance.amount === '80.00')).toBe(true);
    expect(await state(wallet.id)).toEqual(before);
  }, 30_000);
  test('a process killed after commit but before returning its outcome is safe to replay after replacement', async () => {
    const wallet = await open(); const bet = item(wallet); const batchId = crypto.randomUUID(); const child = children[0]!;
    await child.prepare(batchId, [{ ...bet, withholdResponse: true }]);
    const checkpoint = await child.release(batchId);
    expect(checkpoint.type).toBe('committed');
    await child.kill();
    const before = await state(wallet.id);
    expect(before).toMatchObject({ balance: '80.00', debits: '1', ledger: '2', transactions: '2' });
    const saved = await fixture.client.query('SELECT result FROM wagering.wager_transactions WHERE idempotency_key=$1', [bet.key]);
    children[0] = new ProcessingProcess(fixture.url); await children[0].ready;
    const replays = successful(await batch([bet, bet, bet]));
    expect(replays).toEqual(Array.from({ length: 3 }, () => ({ ...saved.rows[0].result, idempotentReplay: true })));
    expect(await state(wallet.id)).toEqual(before);
  }, 30_000);
});
