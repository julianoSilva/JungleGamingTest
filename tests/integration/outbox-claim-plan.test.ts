import { expect, test } from 'bun:test';
import { createTestDatabase } from './test-database';
import { CLAIM_OUTBOX_SQL } from '../../src/modules/wagering/infrastructure/outbox-publisher';

test.skipIf(!process.env.TEST_DATABASE_URL)('outbox migration removes backlog sort from the actual claim and rolls back safely', async () => {
  const fixture = await createTestDatabase(); const db = fixture.client;
  try {
    // Disposable outbox-only backlog; it creates no financial fixtures or external messages.
    await db.query(`INSERT INTO wagering.outbox_messages(id,aggregate_id,event_type,payload,occurred_at)
      SELECT gen_random_uuid(),gen_random_uuid(),'PlanFixture','{}'::jsonb,
        timestamptz '2026-01-01' + i * interval '1 microsecond' FROM generate_series(1,100000) i`);
    await db.query('ANALYZE wagering.outbox_messages');
    let bind = 0; const query = CLAIM_OUTBOX_SQL.replaceAll('?', () => `$${++bind}`);
    async function plan() {
      await db.query('BEGIN');
      try {
        return (await db.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`, [crypto.randomUUID(), 60000])).rows[0]['QUERY PLAN'][0];
      } finally { await db.query('ROLLBACK'); }
    }
    const optimized = await plan();
    expect(JSON.stringify(optimized.Plan)).toContain('outbox_claim_order');
    expect(JSON.stringify(optimized.Plan)).not.toContain('"Node Type":"Sort"');
    expect(JSON.stringify(optimized.Plan)).not.toContain('"Node Type":"Seq Scan"');
    await db.query(await Bun.file(new URL('../../migrations/0003_outbox_claim_order.down.sql', import.meta.url)).text());
    const previous = await plan(); expect(JSON.stringify(previous.Plan)).toContain('"Node Type":"Sort"');
    await db.query(await Bun.file(new URL('../../migrations/0003_outbox_claim_order.up.sql', import.meta.url)).text());
    expect(JSON.stringify((await plan()).Plan)).toContain('outbox_claim_order');
    expect((await db.query('SELECT count(*) FROM wagering.outbox_messages WHERE lease_token IS NOT NULL')).rows[0].count).toBe('0');
    console.log(JSON.stringify({ event: 'outbox_claim_plan_comparison', rows: 100000, before: previous, after: optimized }));
  } finally { await fixture.dispose(); }
}, 30000);
