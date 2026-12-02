import assert from 'node:assert/strict';
import { amount, StressContext, type Result, type Wager, type Wallet } from './context';
import { random } from './options';

type Operation = { kind: string; externalId: string; value: bigint; delta: bigint };
class ModelActor {
  balance = 10_000n; version = 1; completed = 0; replays = 0;
  readonly records: Operation[] = []; readonly reversed = new Set<string>();
  readonly ledger = [{ direction: 'CREDIT', amount: '100.00', balance_before: '0.00', balance_after: '100.00' }];
  private readonly choose: (limit: number) => number;
  constructor(readonly wallet: Wallet, seed: number) { this.choose = random(seed); }
  async perform(ctx: StressContext, queued: boolean, bursts: boolean) {
    let kind = ['BET', 'BET', 'WIN', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK'][this.choose(7)]!;
    const references = this.records.filter(record => kind === 'REFUND' ? record.kind === 'BET' : ['BET', 'WIN', 'REFUND'].includes(record.kind));
    let reference: Operation | undefined;
    if (kind === 'REFUND' || kind === 'ROLLBACK') { reference = references[this.choose(Math.max(1, references.length))]; if (!reference) kind = 'BET'; }
    const value = kind === 'LOSS' ? 0n : reference ? reference.value : BigInt(this.choose(20) + 1);
    const delta = kind === 'LOSS' ? 0n : kind === 'BET' ? -value : kind === 'ROLLBACK' ? -reference!.delta : value;
    const reversal = reference ? `${kind}:${reference.externalId}` : '';
    const failure = reference && this.reversed.has(reversal) ? 'ALREADY_REVERSED' : this.balance + delta < 0n ? kind === 'ROLLBACK' ? 'REVERSAL_INSUFFICIENT_FUNDS' : 'INSUFFICIENT_FUNDS' : undefined;
    const before = this.balance;
    const body = ctx.wager(this.wallet, kind, amount(value), reference?.externalId);
    let result: Result;
    if (queued && this.choose(5) === 0) { await ctx.send(body); result = await ctx.transaction(body); }
    else result = await ctx.submit(body);
    assert.equal(result.status, failure ? 'REJECTED' : 'PROCESSED', `model seed operation ${body.externalTransactionId}`);
    assert.equal(result.failureCode, failure);
    if (!failure) {
      this.balance += delta;
      if (delta) { this.version++; this.ledger.push({ direction: delta > 0n ? 'CREDIT' : 'DEBIT', amount: amount(value), balance_before: amount(before), balance_after: amount(this.balance) }); }
      if (reference) this.reversed.add(reversal);
      this.records.push({ kind, externalId: body.externalTransactionId, value, delta });
    }
    assert.equal(result.balance.amount, amount(this.balance)); this.completed++;
    if (this.choose(10) === 0) {
      const copies = bursts ? Math.min(5, ctx.options.concurrency) : 1;
      await ctx.work(copies, async () => assert.deepEqual(await ctx.submit(body), { ...result, idempotentReplay: true })); this.replays += copies;
    }
  }
  async verify(ctx: StressContext) {
    await ctx.reconcile(this.wallet, amount(this.balance)); assert.equal((await ctx.currentWallet(this.wallet)).version, this.version);
    const ledger = (await ctx.sql.query('SELECT direction,amount,balance_before,balance_after FROM wagering.wallet_ledger_entries WHERE wallet_id=$1 ORDER BY created_at,id', [this.wallet.id])).rows;
    assert.deepEqual(ledger, this.ledger, 'Independent integer-cent ledger model');
  }
}
export async function mixedWorkload(ctx: StressContext, options: { count?: number; seconds?: number; faults?: boolean; queued?: boolean }) {
  const actors = await ctx.work(Math.min(ctx.options.concurrency, options.count ?? ctx.options.concurrency), async index => new ModelActor(await ctx.open(), (ctx.options.seed + index * 7919) >>> 0));
  const started = performance.now(); const deadline = options.seconds ? Date.now() + options.seconds * 1000 : Infinity;
  let reserved = 0; let done = false; let faultWindows = 0; let lastSample = 0;
  const sample = async () => { if (performance.now() - lastSample >= 5000) { lastSample = performance.now(); await ctx.sampleResources(); await ctx.sampleMetrics(); } };
  async function faults() {
    if (!options.faults) return;
    const interval = Math.max(1000, (options.seconds ?? 30) * 1000 / 3);
    let next = Date.now() + interval;
    while (!done && Date.now() < deadline) {
      if (Date.now() >= next) {
        await ctx.control({ unavailable: true }); faultWindows++;
        try { const end = Math.min(deadline, Date.now() + Math.min(1500, interval / 2)); while (!done && Date.now() < end) await Bun.sleep(100); }
        finally { await ctx.control({ unavailable: false }); }
        next = Date.now() + interval;
      }
      await Bun.sleep(100);
    }
  }
  let faultError: unknown;
  const faultTask = faults().catch(error => { faultError = error; done = true; }); let primary: unknown;
  try {
    await ctx.work(actors.length, async index => {
      const actor = actors[index]!;
      while (!done && !ctx.controller.signal.aborted && Date.now() < deadline) {
        const ticket = reserved++; if (ticket >= (options.count ?? Infinity)) break;
        await actor.perform(ctx, options.queued ?? false, true);
        if (index === 0) await sample();
      }
    }, actors.length);
  } catch (error) { primary = error; }
  finally { done = true; await faultTask; await ctx.control({ unavailable: false }); }
  if (primary) throw primary;
  if (faultError) throw faultError;
  ctx.controller.signal.throwIfAborted();
  const seconds = (performance.now() - started) / 1000;
  for (const actor of actors) await actor.verify(ctx);
  const completed = actors.reduce((total, actor) => total + actor.completed, 0); assert.ok(completed > 0);
  if (options.faults) assert.ok(faultWindows > 0, 'Sustained fault profile did not exercise a fault window');
  return { completedOperations: completed, duplicateRequests: actors.reduce((total, actor) => total + actor.replays, 0), actors: actors.length,
    actualWorkloadSeconds: seconds, requestedSeconds: options.seconds ?? null, completedOperationsPerSecond: completed / seconds, brokerFaultWindows: faultWindows,
    oracle: 'Independent bigint-cent expected balances, wallet versions and every ledger row', seed: ctx.options.seed };
}
