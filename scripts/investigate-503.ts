import { mkdir } from 'node:fs/promises';
import { StressContext } from '../tests/stress/context';
import { parseOptions } from '../tests/stress/options';
import { financial } from '../tests/stress/financial';
import { Measurements } from '../tests/stress/measurements';
import assert from 'node:assert/strict';
import { Client } from 'pg';

const controlled = process.argv.includes('--controlled');
const options = parseOptions(['--profile', 'full', '--scenarios', '1-6', ...process.argv.slice(2).filter(arg => arg !== '--controlled')]);
const ctx = new StressContext(options, new URL('../tests/stress/diagnostic-compose.yaml', import.meta.url));
const directory = new URL('../.stress/', import.meta.url); await mkdir(directory, { recursive: true });
const file = new URL(`investigate-503-${ctx.docker.name}.json`, directory);
const phases: Record<string, unknown>[] = [];
const report: Record<string, unknown> = { project: ctx.docker.name, purpose: 'Diagnosis, not an acceptance pass', options, phases };
const save = () => Bun.write(file, JSON.stringify(report, null, 2) + '\n');
const interrupt = () => ctx.controller.abort(new Error('Diagnostic interrupted'));
process.on('SIGINT', interrupt); process.on('SIGTERM', interrupt);
let stopped = false; let sampler: Promise<void> | undefined; let phase = 'startup';
const recent: unknown[] = []; const blocking: unknown[] = [];
async function run(label: string, number: number) {
  phase = label; console.log(`RUN ${label}`); const start = performance.now(); ctx.current = new Measurements();
  const entry: Record<string, unknown> = { label }; phases.push(entry);
  try { entry.evidence = await financial[number]!(ctx); entry.status = 'passed'; }
  catch (error) { entry.status = 'failed'; entry.error = error instanceof Error ? error.message : String(error); entry.database = [...recent]; }
  entry.durationMs = Math.round(performance.now() - start); entry.measurements = ctx.current.snapshot((performance.now() - start) / 1000); ctx.current = undefined;
  try { entry.audit = await ctx.audit(); await ctx.drain(); } catch (error) { entry.auditError = String(error); }
  await save(); console.log(`${entry.status} ${label}`);
}
try {
  await ctx.initialize();
  report.apiNetworks = await Promise.all(ctx.apis.map(async id => ({ id, networks: (await ctx.docker.inspect(id)).NetworkSettings.Networks })));
  sampler = (async () => { while (!stopped) {
    try {
      const rows = (await ctx.sql.query(`SELECT pid,client_addr,application_name,state,wait_event_type,wait_event,
        extract(epoch from (clock_timestamp()-xact_start))*1000 AS transaction_age_ms,
        split_part(ltrim(query),' ',1) AS command,pg_blocking_pids(pid) AS blockers
        FROM pg_stat_activity WHERE datname=current_database() AND backend_type='client backend' AND pid<>pg_backend_pid()`)).rows;
      const sample = { timestamp: new Date().toISOString(), phase, rows }; recent.push(sample); if (recent.length > 30) recent.shift();
      if (rows.some(row => row.blockers.length || row.state === 'idle in transaction')) { blocking.push(sample); if (blocking.length > 200) blocking.shift(); }
    } catch (error) { report.samplerError = String(error); }
    await Bun.sleep(200);
  } })();
  if (controlled) {
    // A deliberate overload experiment distinguishes pool acquisition failures from SQL lock timeouts.
    // It does not establish the cause of a historical failure that lacked these diagnostics.
    phase = 'controlled-wallet-lock'; const wallet = await ctx.open();
    const jobs = Array.from({ length: 50 }, () => ctx.wager(wallet, 'WIN'));
    const blocker = new Client({ connectionString: ctx.databaseUrl }); await blocker.connect();
    let responses;
    try {
      await blocker.query('BEGIN'); await blocker.query('SELECT id FROM wagering.wallets WHERE id=$1 FOR UPDATE', [wallet.id]);
      const pending = Promise.allSettled(jobs.map(body => ctx.attempt(body, body.externalTransactionId, 0)));
      try { await Bun.sleep(7000); } finally { await blocker.query('ROLLBACK'); }
      responses = (await pending).map(result => { if (result.status === 'rejected') throw result.reason; return result.value; });
    } finally { await blocker.end(); }
    const statuses: Record<string, number> = {};
    for (const response of responses) statuses[response.status] = (statuses[response.status] ?? 0) + 1;
    for (const job of jobs) assert.equal((await ctx.submit(job)).status, 'PROCESSED');
    await ctx.reconcile(wallet, '100.50');
    assert.equal(await ctx.count('wallet_ledger_entries', wallet), 51);
    phases.push({ label: phase, injectedLockMs: 7000, requests: 50, targetApis: 1, statuses, replayedEveryRequest: true, audit: await ctx.audit() });
    await ctx.drain();
  } else {
    for (let n = 1; n <= 6; n++) await run(`prefix-ST-${n}`, n);
    for (let n = 1; n <= 2; n++) await run(`repeat-ST-6-${n}`, 6);
    phase = 'idle'; await Bun.sleep(35_000); await run('after-idle-ST-6', 6);
  }
  report.status = 'investigation_completed';
} catch (error) { report.error = String(error); report.status = 'failed'; process.exitCode = 1; }
finally {
  stopped = true; await sampler;
  try {
    if (ctx.created) {
      const logs = await ctx.logs(ctx.apis);
      report.poolFailures = logs.filter(row => row.event === 'stress_pool_acquire_failed');
      report.poolConfigs = logs.filter(row => row.event === 'stress_pool_config');
      report.poolSamples = logs.filter(row => row.event === 'stress_pool_sample');
      report.blockingSamples = blocking;
      await Bun.write(new URL(`investigate-503-${ctx.docker.name}.log`, directory), await ctx.docker.compose(['logs', '--no-color', '--no-log-prefix']));
    }
  } finally {
    ctx.sqs?.destroy(); await ctx.sql?.end();
    try { if (ctx.created) { await ctx.docker.cleanup(); report.cleanedUp = true; } }
    finally { process.off('SIGINT', interrupt); process.off('SIGTERM', interrupt); await save(); console.log(file.pathname); }
  }
}
