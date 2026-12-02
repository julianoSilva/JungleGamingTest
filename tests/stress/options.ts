import { quickScenarios, scenarios } from './catalog';
export interface StressOptions { profile: 'quick' | 'full'; operations: number; concurrency: number; seed: number; duration: number; drainTimeout: number; selected: number[]; load: boolean; help: boolean; list: boolean }
export function parseOptions(args: string[]): StressOptions {
  const values = new Map<string, string>(); const flags = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!;
    if (['--help', '--list', '--load'].includes(key)) { if (flags.has(key)) throw new Error(`Duplicate ${key}`); flags.add(key); continue; }
    if (!['--profile', '--operations', '--concurrency', '--seed', '--duration', '--drain-timeout', '--scenarios'].includes(key)) throw new Error(`Unknown option: ${key}`);
    if (values.has(key)) throw new Error(`Duplicate ${key}`);
    const value = args[++i]; if (!value || value.startsWith('--')) throw new Error(`Missing value: ${key}`); values.set(key, value);
  }
  const profile = values.get('--profile') ?? (flags.has('--load') ? 'full' : 'quick');
  if (!['quick', 'full'].includes(profile)) throw new Error('Profile must be quick or full');
  function integer(key: string, fallback: number, min: number, max: number) {
    const raw = values.get(key) ?? String(fallback);
    if (!/^\d+$/.test(raw)) throw new Error(`${key} must be an integer`);
    const value = Number(raw); if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${key} must be ${min}..${max}`); return value;
  }
  let selected = flags.has('--load') ? [37,38,39,36] : profile === 'quick' ? [...quickScenarios] : Array.from({ length: scenarios.length }, (_, i) => i + 1);
  if (values.has('--scenarios')) {
    if (flags.has('--load')) throw new Error('--load cannot be combined with --scenarios');
    const result = new Set<number>();
    for (const token of values.get('--scenarios')!.split(',')) {
      const match = /^(?:ST-)?(\d{1,2})(?:-(\d{1,2}))?$/i.exec(token);
      if (!match) throw new Error('Use --scenarios 1,7,25-30 or ST-01,ST-07');
      const start = Number(match[1]); const end = Number(match[2] ?? start);
      if (start < 1 || end > scenarios.length || end < start) throw new Error(`Scenario range must be 1..${scenarios.length}`);
      for (let n = start; n <= end; n++) result.add(n);
    }
    selected = [...result].sort((a, b) => a - b);
  }
  return { profile: profile as 'quick' | 'full', operations: integer('--operations', profile === 'quick' ? 1000 : 10_000, 100, 100_000),
    concurrency: integer('--concurrency', profile === 'quick' ? 20 : 50, 1, 200), seed: integer('--seed', 2026, 0, 0xffffffff),
    duration: integer('--duration', profile === 'quick' ? 30 : 600, 3, 3600), drainTimeout: integer('--drain-timeout', profile === 'quick' ? 90 : 300, 90, 1800),
    selected, load: flags.has('--load'), help: flags.has('--help'), list: flags.has('--list') };
}
export function random(seed: number) { let state = seed >>> 0; return (limit: number) => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state % limit; }; }
export async function parallel<T>(count: number, concurrency: number, action: (index: number) => Promise<T>): Promise<T[]> {
  const results: T[] = new Array(count); let next = 0; let failed = false;
  const outcomes = await Promise.allSettled(Array.from({ length: Math.min(count, concurrency) }, async () => {
    while (!failed) { const index = next++; if (index >= count) return; try { results[index] = await action(index); } catch (error) { failed = true; throw error; } }
  }));
  for (const result of outcomes) if (result.status === 'rejected') throw result.reason;
  return results;
}
