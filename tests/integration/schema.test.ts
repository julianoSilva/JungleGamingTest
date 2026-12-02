import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { Client } from 'pg';
import { readdir } from 'node:fs/promises';
import { createOrm } from '../../src/shared/infrastructure/persistence/orm';
import { WalletEntity, LedgerEntity } from '../../src/shared/infrastructure/persistence/entities';
import { rehydrateWallet, walletRecord } from '../../src/shared/infrastructure/persistence/mappers';
import { Wallet } from '../../src/modules/wallets/domain/wallet';
import { Money } from '../../src/shared/domain/money';
import { createTestDatabase } from './test-database';

// Opt-in: the supplied role must be able to create/drop a disposable database.
// Never run destructive schema tests against the developer's application database.
describe.skipIf(!process.env.TEST_DATABASE_URL)('PostgreSQL financial schema', () => {
  let database: Client;
  let url: string;
  let fixture: Awaited<ReturnType<typeof createTestDatabase>>;
  const migration = (suffix: string) => Bun.file(new URL(`../../migrations/${suffix}`, import.meta.url)).text();

  beforeAll(async () => {
    fixture = await createTestDatabase();
    database = fixture.client;
    url = fixture.url;
  }, 30_000);
  afterAll(async () => {
    await fixture?.dispose();
  });
  beforeEach(async () => { await database.query('BEGIN'); });
  afterEach(async () => { await database.query('ROLLBACK'); });

  async function rejects(action: () => Promise<unknown>, code = '23514', constraint?: string) {
    await database.query('SAVEPOINT invalid_operation');
    let caught: unknown;
    try { await action(); await database.query('SET CONSTRAINTS ALL IMMEDIATE'); }
    catch (error) { caught = error; }
    await database.query('ROLLBACK TO SAVEPOINT invalid_operation');
    expect(caught).toHaveProperty('code', code);
    if (constraint) expect(caught).toHaveProperty('constraint', constraint);
  }
  async function wallet(balance = '0.00') {
    const id = crypto.randomUUID(); const player = crypto.randomUUID();
    await database.query(`INSERT INTO wagering.wallets(id,player_id,currency,balance,created_at,updated_at)
      VALUES ($1,$2,'BRL',$3,now(),now())`, [id, player, balance]);
    return { id, player };
  }
  async function transaction(w: { id: string; player: string }, options: {
    kind?: string; status?: string; amount?: string; key?: string; reference?: string; referenceExternal?: string;
  } = {}) {
    const id = crypto.randomUUID();
    await database.query(`INSERT INTO wagering.wager_transactions
      (id,provider_id,external_transaction_id,idempotency_key,payload_hash,wallet_id,player_id,currency,
       round_id,game_id,kind,amount,status,reference_transaction_id,reference_external_transaction_id,created_at,processed_at)
      VALUES ($1::uuid,'provider',$1::text,$2,$3,$4,$5,'BRL','round','game',$6,$7,$8,$9,$10,now(),
        CASE WHEN $8 = 'PROCESSED' THEN now() ELSE NULL END)`,
    [id, options.key ?? id, 'a'.repeat(64), w.id, w.player, options.kind ?? 'BET', options.amount ?? '10.00',
      options.status ?? 'PENDING', options.reference ?? null, options.referenceExternal ?? null]);
    return id;
  }
  async function entry(w: { id: string }, tx: string, before: string, after: string, amount: string, direction = 'CREDIT') {
    const id = crypto.randomUUID();
    await database.query(`INSERT INTO wagering.wallet_ledger_entries
      (id,wallet_id,transaction_id,direction,amount,currency,balance_before,balance_after,created_at)
      VALUES ($1,$2,$3,$4,$5,'BRL',$6,$7,now())`, [id, w.id, tx, direction, amount, before, after]);
    return id;
  }
  async function funded() {
    const w = await wallet('100.00');
    const tx = await transaction(w, { kind: 'OPENING', status: 'PROCESSED', amount: '100.00' });
    const ledger = await entry(w, tx, '0.00', '100.00', '100.00');
    await database.query('SET CONSTRAINTS ALL IMMEDIATE');
    await database.query('SET CONSTRAINTS ALL DEFERRED');
    return { ...w, tx, ledger };
  }

  test('accepts atomic opening funding; PostgreSQL returns exact decimal strings', async () => {
    const w = await funded();
    const result = await database.query('SELECT balance,version FROM wagering.wallets WHERE id=$1', [w.id]);
    expect(result.rows[0]).toEqual({ balance: '100.00', version: 1 });
  });
  test('enforces wallet uniqueness, currency ownership, nonnegativity, and version rules', async () => {
    const w = await wallet();
    await rejects(() => database.query(`INSERT INTO wagering.wallets(id,player_id,currency,created_at,updated_at)
      VALUES ($1,$2,'BRL',now(),now())`, [crypto.randomUUID(), w.player]), '23505');
    await rejects(() => database.query('UPDATE wagering.wallets SET balance=-1 WHERE id=$1', [w.id]));
    await rejects(() => database.query("UPDATE wagering.wallets SET balance='NaN',version=2 WHERE id=$1", [w.id]));
    await rejects(() => database.query('UPDATE wagering.wallets SET version=2 WHERE id=$1', [w.id]));
    await rejects(() => transaction({ ...w, player: crypto.randomUUID() }), '23503');
  });
  test.each(['0.001', '1.999', '25.009', '25.000'])('rejects extra monetary decimal places without rounding: %s', async (amount) => {
    await rejects(() => wallet(amount), '23514', 'wallets_balance_scale');
    const w = await wallet();
    await rejects(() => database.query('UPDATE wagering.wallets SET balance=$1,version=version+1 WHERE id=$2', [amount, w.id]), '23514', 'wallets_balance_scale');
    await rejects(() => transaction(w, { amount }), '23514', 'wager_amount_scale');
    const tx = await transaction(w);
    // Assert the named scale guard, rather than passing on an unrelated arithmetic failure.
    await rejects(() => entry(w, tx, '0.00', '100.00', amount), '23514', 'ledger_amount_scale');
    await rejects(() => entry(w, tx, amount, '100.00', '1.00'), '23514', 'ledger_balance_before_scale');
    await rejects(() => entry(w, tx, '0.00', amount, '1.00'), '23514', 'ledger_balance_after_scale');
    expect((await database.query('SELECT balance FROM wagering.wallets WHERE id=$1', [w.id])).rows[0].balance).toBe('0.00');
  });
  test('retains finite nonnegative monetary limits with unconstrained numeric storage', async () => {
    for (const amount of ['NaN', 'Infinity', '-Infinity', '-0.01', '1000000000000000000.00']) {
      await rejects(() => wallet(amount));
      const w = await wallet(); await rejects(() => transaction(w, { amount }));
    }
    const w = await funded();
    const metadata = await database.query(`SELECT numeric_precision,numeric_scale FROM information_schema.columns
      WHERE table_schema='wagering' AND table_name='wallets' AND column_name='balance'`);
    expect(metadata.rows[0]).toEqual({ numeric_precision: null, numeric_scale: null });
    expect((await database.query('SELECT balance FROM wagering.wallets WHERE id=$1', [w.id])).rows[0].balance).toBe('100.00');
  });
  test('requires matching ledger for all funding and processed financial transactions', async () => {
    await rejects(() => wallet('100'));
    const w = await wallet();
    await rejects(() => transaction(w, { kind: 'WIN', status: 'PROCESSED' }));
    const pending = await transaction(w);
    await rejects(() => entry(w, pending, '0', '10', '10'));
  });
  test('makes ledger update, delete, and truncate impossible and checks arithmetic', async () => {
    const w = await funded();
    await rejects(() => database.query('UPDATE wagering.wallet_ledger_entries SET amount=1 WHERE id=$1', [w.ledger]));
    await rejects(() => database.query('DELETE FROM wagering.wallet_ledger_entries WHERE id=$1', [w.ledger]));
    await rejects(() => database.query('TRUNCATE wagering.wallet_ledger_entries'));
    const tx = await transaction(w);
    await rejects(() => entry(w, tx, '100', '200', '10'));
    await rejects(() => entry(w, w.tx, '0', '100', '100'), '23505');
  });
  test('enforces persisted idempotency and immutable terminal outcomes', async () => {
    const w = await funded();
    await transaction(w, { key: 'same-key' });
    await rejects(() => transaction(w, { key: 'same-key' }), '23505');
    await rejects(() => database.query(`UPDATE wagering.wager_transactions SET status='PENDING',processed_at=NULL WHERE id=$1`, [w.tx]));
    const pending = await transaction(w);
    await rejects(() => database.query('UPDATE wagering.wager_transactions SET amount=11 WHERE id=$1', [pending]));
  });
  test('LOSS processes without a ledger entry and cannot move money', async () => {
    const w = await wallet();
    const loss = await transaction(w, { kind: 'LOSS', amount: '0', status: 'PROCESSED' });
    await database.query('SET CONSTRAINTS ALL IMMEDIATE');
    await rejects(() => entry(w, loss, '0', '1', '1'));
    await rejects(() => transaction(w, { kind: 'LOSS', amount: '1' }));
  });
  test('limits successful reversals and rejects mismatched reference amounts', async () => {
    const w = await funded();
    const bet = await transaction(w, { status: 'PROCESSED', amount: '20' });
    await entry(w, bet, '100', '80', '20', 'DEBIT');
    await database.query('UPDATE wagering.wallets SET balance=80,version=2 WHERE id=$1', [w.id]);
    const refund = await transaction(w, { kind: 'REFUND', status: 'PROCESSED', amount: '20', reference: bet, referenceExternal: bet });
    await entry(w, refund, '80', '100', '20');
    await database.query('UPDATE wagering.wallets SET balance=100,version=3 WHERE id=$1', [w.id]);
    await database.query('SET CONSTRAINTS ALL IMMEDIATE');
    await rejects(() => transaction(w, { kind: 'REFUND', status: 'PROCESSED', amount: '20', reference: bet, referenceExternal: bet }), '23505');
    await rejects(() => transaction(w, { kind: 'ROLLBACK', status: 'PROCESSED', amount: '19', reference: bet, referenceExternal: bet }));
  });
  test('inbox deduplication is scoped by consumer and SQL rollback is atomic across tables', async () => {
    const w = await wallet();
    await database.query(`INSERT INTO wagering.inbox_messages VALUES ('consumer','message',$1,now(),NULL)`, ['a'.repeat(64)]);
    await rejects(() => database.query(`INSERT INTO wagering.inbox_messages VALUES ('consumer','message',$1,now(),NULL)`, ['a'.repeat(64)]), '23505');
    await database.query('SAVEPOINT atomic_work');
    const tx = await transaction(w);
    await database.query(`INSERT INTO wagering.outbox_messages(id,aggregate_id,event_type,payload,occurred_at)
      VALUES ($1,$2,'Test','{}',now())`, [tx, w.id]);
    await database.query(`UPDATE wagering.inbox_messages SET processed_at=now()`);
    await database.query('ROLLBACK TO SAVEPOINT atomic_work');
    expect((await database.query('SELECT * FROM wagering.outbox_messages')).rowCount).toBe(0);
    expect((await database.query('SELECT * FROM wagering.wager_transactions')).rowCount).toBe(0);
    expect((await database.query('SELECT processed_at FROM wagering.inbox_messages')).rows[0].processed_at).toBeNull();
  });
  test('MikroORM discovers mappings, preserves decimal strings, and rehydrates domain objects', async () => {
    const orm = await createOrm(url);
    const marker = new Error('Rollback test');
    try {
      await expect(orm.em.fork().transactional(async (em) => {
        const wallet = Wallet.open({ id: crypto.randomUUID(), playerId: crypto.randomUUID(), initialBalance: Money.zero('BRL'), at: new Date() });
        em.persist(em.create(WalletEntity, walletRecord(wallet))); await em.flush(); em.clear();
        const loaded = await em.findOneOrFail(WalletEntity, { id: wallet.id });
        expect(typeof loaded.balance).toBe('string');
        expect(rehydrateWallet(loaded).balance.toString()).toBe('0.00');
        // Ledger mapping is discoverable with all money fields represented as strings.
        expect(orm.getMetadata().get(LedgerEntity).properties.amount.customType?.compareAsType()).toBe('string');
        throw marker;
      })).rejects.toThrow('Rollback test');
    } finally { await orm.close(true); }
  }, 15_000);
  test('financial migration can be reversed and reapplied', async () => {
    const dependent = (await readdir(new URL('../../migrations/', import.meta.url))).filter(name => name.endsWith('.up.sql') && name >= '0002_').sort();
    for (const name of [...dependent].reverse()) await database.query(await migration(name.replace('.up.sql', '.down.sql')));
    expect((await database.query("SELECT to_regclass('wagering.wallets') AS name")).rows[0].name).toBeNull();
    for (const name of dependent) await database.query(await migration(name));
    expect((await database.query("SELECT to_regclass('wagering.wallets') AS name")).rows[0].name).not.toBeNull();
  });
});
