import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { StressContext, until } from './context';
import { scenarios, scenarioId } from './catalog';
import { financial } from './financial';
import { recovery } from './recovery';
import { operations } from './operations';
import { security } from './security';
import { Measurements } from './measurements';
import type { StressOptions } from './options';

export async function runStress(options: StressOptions) {
  const ctx = new StressContext(options); const directory = new URL('../../.stress/', import.meta.url); await mkdir(directory, { recursive: true });
  const results: unknown[] = []; const started = performance.now();
  const report: Record<string, unknown> = { project: ctx.docker.name, startedAt: new Date().toISOString(), options, scenarios: results,
    unselected: scenarios.map((name, i) => ({ id: scenarioId(i), name })).filter((_, i) => !options.selected.includes(i + 1)),
    limits: ['LocalStack emulator; existing development services untouched', 'Financial oracle uses bigint cents; telemetry uses numeric durations/counts', 'No hardware-independent performance threshold; expected fault errors are reported', 'Resource trends are evidence for investigation, not proof of absence of leaks'] };
  const reportFile = new URL(`${ctx.docker.name}.json`, directory);
  const interrupt = () => ctx.controller.abort(new Error('Stress run interrupted; cleaning isolated resources'));
  process.on('SIGINT', interrupt); process.on('SIGTERM', interrupt);
  const record = () => Bun.write(reportFile, JSON.stringify(report, (_, value) => typeof value === 'bigint' ? value.toString() : value, 2) + '\n');
  try {
    report.docker = await ctx.docker.command(['version', '--format', '{{.Server.Version}}']); report.compose = await ctx.docker.command(['compose', 'version', '--short']);
    const projects = JSON.parse(await ctx.docker.command(['compose', 'ls', '--all', '--format', 'json'])) as { Name: string }[];
    assert.ok(!projects.some(project => project.Name === ctx.docker.name));
    console.log(`Starting isolated stress project ${ctx.docker.name}; ${options.selected.length}/${scenarios.length} scenarios, seed ${options.seed}`); await record();
    await ctx.initialize();
    report.bun = await ctx.docker.command(['exec', ctx.apis[0]!, 'bun', '--version']);
    report.postgres = (await ctx.sql.query('SHOW server_version')).rows[0]!.server_version;
    report.localstack = ((await (await fetch(`${ctx.broker}/_localstack/health`)).json()) as { version: string }).version;
    report.instances = await Promise.all([...ctx.apis, ...ctx.workers].map(async id => { const item = await ctx.docker.inspect(id); return { id, pid: item.State.Pid, command: item.Config.Cmd }; }));
    report.authentication = ctx.identity.summary();
    const handlers = { ...financial, ...recovery, ...operations, ...security };
    for (const number of options.selected) {
      const name = scenarios[number - 1]!; const id = scenarioId(number - 1); const start = performance.now(); ctx.current = new Measurements();
      const entry: Record<string, unknown> = { id, name, status: 'running' }; results.push(entry); await record(); console.log(`RUN ${id} ${name}`);
      try {
        entry.evidence = await handlers[number]!(ctx);
        await ctx.drain();
        await until(async () => { const depth = await ctx.queueDepth(); assert.ok(depth?.ApproximateNumberOfMessages !== undefined && depth.ApproximateNumberOfMessagesNotVisible !== undefined);
          return depth.ApproximateNumberOfMessages === '0' && depth.ApproximateNumberOfMessagesNotVisible === '0'; }, 'input queue drained', 60_000);
        entry.audit = await ctx.audit(); entry.status = 'passed'; console.log(`PASS ${id}`);
      } catch (error) { entry.status = 'failed'; entry.error = error instanceof Error ? error.message : String(error); throw error; }
      finally { entry.durationMs = Math.round(performance.now() - start); entry.measurements = ctx.current.snapshot((performance.now() - start) / 1000); ctx.current = undefined; await record(); }
    }
    report.finalAudit = await ctx.audit(); report.status = 'passed'; console.log(`Stress suite passed: ${options.selected.length} scenarios.`);
  } catch (error) {
    report.status = ctx.controller.signal.aborted ? 'interrupted' : 'failed'; report.error = error instanceof Error ? error.message : String(error);
    try { if (ctx.proxy) report.transport = await ctx.control(); } catch {}
    try { if (ctx.sql) report.pending = (await ctx.sql.query('SELECT id,attempts,leased_until,next_attempt_at FROM wagering.outbox_messages WHERE published_at IS NULL')).rows; } catch {}
    throw error;
  } finally {
    try {
      if (ctx.created) {
        try { await Bun.write(new URL(`${ctx.docker.name}.log`, directory), await ctx.docker.compose(['logs', '--no-color', '--no-log-prefix'])); } catch {}
      }
      ctx.sqs?.destroy(); await ctx.sql?.end();
    } finally {
      try { if (ctx.created) { await ctx.docker.cleanup(); report.cleanedUp = true; } }
      finally {
        report.finishedAt = new Date().toISOString(); report.durationSeconds = (performance.now() - started) / 1000;
        report.measurements = ctx.measurements.snapshot(Number(report.durationSeconds)); report.resources = ctx.resources; report.observability = ctx.observations; report.clockAdjustments = ctx.clockAdjustments;
        report.deliveredEvents = ctx.delivered; report.duplicateEvents = ctx.duplicateEvents; report.logicalEventEffects = ctx.seen.size;
        report.authentication = ctx.identity.summary();
        process.off('SIGINT', interrupt); process.off('SIGTERM', interrupt);
        await record(); console.log(`Stress evidence: ${reportFile.pathname}`);
      }
    }
  }
}
