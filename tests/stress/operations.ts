import assert from 'node:assert/strict';
import { fixtureFetch as fetch, fixtureAuthorization } from '../auth/signed-fixture';
import { amount, StressContext, until } from './context';
import { mixedWorkload } from './workload';

interface Page { items: { id: string }[]; nextCursor: string | null }
async function readLedger(c: StressContext, id: string) {
  const ids: string[] = []; let cursor: string | null = null;
  do {
    const response: { status: number; body: Page } = await c.request<Page>(`/wallets/${id}/ledger?limit=7${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    assert.equal(response.status, 200); ids.push(...response.body.items.map(item => item.id)); cursor = response.body.nextCursor;
  } while (cursor);
  assert.equal(new Set(ids).size, ids.length, 'Repeated ledger entry across pages'); return ids;
}
export const operations: Record<number, (ctx: StressContext) => Promise<unknown>> = {
  31: async c => {
    const wallet = await c.open(); await c.work(c.batch, () => c.submit(c.wager(wallet, 'WIN')));
    const original = await readLedger(c, wallet.id); const writer = c.work(c.batch, () => c.submit(c.wager(wallet, 'WIN')));
    const during = await readLedger(c, wallet.id); await writer;
    assert.ok(original.every(id => during.includes(id)), 'Existing entries skipped during live pagination');
    const all = await readLedger(c, wallet.id); assert.equal(all.length, 1 + c.batch * 2); assert.ok(during.every(id => all.includes(id)));
    const other = await c.open(); const anchor = (await c.request<Page>(`/wallets/${wallet.id}/ledger?limit=1`)).body.nextCursor!;
    assert.equal((await c.request(`/wallets/${other.id}/ledger?cursor=${encodeURIComponent(anchor)}`)).status, 400);
    return { originalEntries: original.length, observedDuringWrites: during.length, finalEntries: all.length, crossWalletCursorRejected: true };
  },
  32: async c => {
    const wallet = await c.open(); const body = c.wager(wallet, 'BET', '20.00'); const saved = await c.submit(body);
    await c.work(c.batch, async i => {
      if (i % 2) await c.submit(c.wager(wallet, 'WIN'));
      else {
        const byId = await c.request(`/wagering/transactions/${saved.transactionId}`);
        const byExternal = await c.request(`/providers/${body.providerId}/wagering/transactions/${body.externalTransactionId}`);
        assert.equal(byId.status, 200); assert.deepEqual(byExternal.body, byId.body);
        assert.deepEqual(await c.submit(body), { ...saved, idempotentReplay: true });
      }
    });
    await c.reconcile(wallet, amount(8000n + BigInt(Math.floor(c.batch / 2))));
    return { lookupAndWriteOperations: c.batch, savedHistoricalBalance: '80.00', currentBalance: (await c.currentWallet(wallet)).balance.amount };
  },
  33: async c => {
    const wallet = await c.open();
    await c.work(c.batch * 2, async i => { if (i % 2) await c.submit(c.wager(wallet, 'WIN')); else await c.reconcile(wallet); });
    await c.reconcile(wallet, amount(10_000n + BigInt(c.batch)));
    return { concurrentSnapshotChecks: c.batch, concurrentCredits: c.batch, consistent: true };
  },
  34: async c => {
    const wallet = await c.open(); const body = c.wager(wallet, 'WIN'); const secret = (await fixtureAuthorization({ providerId: 'stress' })).slice('Bearer '.length);
    const result = await c.request('/wagering/transactions', body, { 'Idempotency-Key': body.externalTransactionId, 'X-Correlation-Id': body.externalTransactionId, Authorization: `Bearer ${secret}` }); assert.equal(result.status, 200);
    for (let i = 0; i < 3; i++) { assert.equal((await c.request('/health/live', undefined, {}, i)).status, 200); assert.equal((await c.request('/health/ready', undefined, {}, i)).status, 200); }
    const targets = [...c.apiUrls, ...await Promise.all(c.workers.map(id => c.docker.endpoint(id, 3001)))];
    await c.work(Math.min(c.batch, 30), async index => {
      const response = await fetch(`${targets[index % targets.length]}/metrics`, { signal: AbortSignal.timeout(5000) }); assert.equal(response.status, 200);
      const text = await response.text(); assert.ok(text.includes('wagering_outbox_pending')); assert.ok(text.includes('wagering_reference_pending'));
      assert.ok(!text.includes(wallet.id)); assert.ok(!text.includes(body.externalTransactionId)); assert.ok(!text.includes(secret));
    });
    // A diagnostic-only corruption fixture; session-local trigger bypass never
    // changes another connection's protections and is restored automatically.
    async function setBalance(value: string) {
      await c.sql.query('BEGIN');
      try { await c.sql.query('SET LOCAL session_replication_role=replica'); await c.sql.query('UPDATE wagering.wallets SET balance=$1 WHERE id=$2', [value, wallet.id]); await c.sql.query('COMMIT'); }
      catch (error) { await c.sql.query('ROLLBACK'); throw error; }
    }
    const stored = (await c.currentWallet(wallet)).balance.amount;
    try {
      await setBalance('101.01'); const before = await c.snapshot(wallet);
      const response = await c.request<{ consistent: boolean; difference: { amount: string } }>(`/wallets/${wallet.id}/reconciliation`, {});
      assert.equal(response.status, 200); assert.equal(response.body.consistent, false); assert.equal(response.body.difference.amount, '1.00');
      assert.deepEqual(await c.snapshot(wallet), before, 'Reconciliation repaired financial state');
      assert.equal((await c.request('/health/ready')).status, 200);
    } finally { await setBalance(stored); }
    const records = await c.logs(); assert.ok(records.some(item => item.correlationId === body.externalTransactionId && item.event === 'wager_committed'));
    assert.ok(records.some(item => item.walletId === wallet.id && item.event === 'reconciliation_discrepancy'));
    assert.ok(!JSON.stringify(records).includes(secret));
    for (const record of records) for (const key of Object.keys(record)) assert.ok(!/^(amount|balance|payload|authorization|receiptHandle|sql|password)$/i.test(key));
    await c.reconcile(wallet, stored);
    return { scrapeTargets: targets.length, diagnosticCorruptionRestored: true, reconciliationWasReadOnly: true, tokenRedacted: true };
  },
  35: async c => {
    const wallet = await c.open(); const body = c.wager(wallet, 'BET', '20.00'); const original = await c.submit(body); await c.drain();
    const rounds = c.options.profile === 'full' ? 3 : 1; const shutdowns = [];
    for (let i = 0; i < rounds; i++) {
      const before = await c.snapshot(wallet); const started = performance.now();
      await c.docker.command(['restart', '--time', '40', ...c.apis, ...c.workers], 60_000);
      await c.refreshApis(); for (const worker of c.workers) await c.readyWorker(worker);
      assert.deepEqual(await c.snapshot(wallet), before); assert.deepEqual(await c.submit(body), { ...original, idempotentReplay: true });
      shutdowns.push(Math.round(performance.now() - started));
    }
    const records = await c.logs(c.workers);
    for (const phase of ['begin', 'end']) assert.ok(records.filter(item => item.event === 'worker_shutdown' && item.phase === phase).length >= rounds * 3);
    // Disconnected LocalStack long polls can outlive callers for 20 seconds.
    // Keep that emulator warm-up outside the measured restart durations.
    await Bun.sleep(21_000);
    await c.reconcile(wallet, '80.00'); return { restartRounds: rounds, fleetRestartMs: shutdowns, historicalResultPreserved: true };
  },
  36: async c => {
    await c.sampleResources(); await c.sampleMetrics();
    const metrics = await mixedWorkload(c, { seconds: c.options.duration, queued: true, faults: true });
    await c.drain(); await c.audit(); const finalResources = await c.sampleResources(); await c.sampleMetrics();
    await until(async () => { const values = await c.queueDepth(); return values?.ApproximateNumberOfMessages === '0' && values.ApproximateNumberOfMessagesNotVisible === '0'; }, 'load input fully drained');
    return { ...metrics, resources: finalResources, resourcePolicy: 'Sampled Docker CPU/memory/PIDs retained for trend review; no uncalibrated memory or latency threshold is claimed' };
  },
};
