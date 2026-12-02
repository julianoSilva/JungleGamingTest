import { expect, test } from 'bun:test';
import { parseOptions, parallel } from '../stress/options';
import { scenarios } from '../stress/catalog';
import { Measurements } from '../stress/measurements';

test('stress profiles, explicit subsets, and load duration are reproducible and separate', () => {
  expect(scenarios).toHaveLength(39);
  expect(parseOptions([])).toMatchObject({ profile: 'quick', concurrency: 20, operations: 1000, seed: 2026 });
  expect(parseOptions(['--profile', 'full']).selected).toHaveLength(39);
  expect(parseOptions(['--scenarios', 'ST-01,7,25-27,7']).selected).toEqual([1, 7, 25, 26, 27]);
  expect(parseOptions(['--load', '--duration', '5'])).toMatchObject({ selected: [37,38,39,36], duration: 5, profile: 'full' });
});
for (const args of [['--url', 'http://production'], ['--profile', 'invalid'], ['--duration', '0'], ['--duration', '2'], ['--duration', 'NaN'], ['--drain-timeout', '89'], ['--concurrency', '201'],
  ['--operations', '-1'], ['--scenarios', '0'], ['--scenarios', '40'], ['--scenarios', '8-2'], ['--seed'], ['--seed', '1', '--seed', '2'], ['--load', '--scenarios', '1']]) test(`rejects invalid stress arguments ${JSON.stringify(args)} before Docker`, () => {
  expect(() => parseOptions(args)).toThrow();
});
test('bounded scheduler observes all failures and drains in-flight work before rejection', async () => {
  let active = 0; let finished = 0; let max = 0;
  await expect(parallel(50, 3, async i => { active++; max = Math.max(max, active); try { await Bun.sleep(i === 0 ? 1 : 5); if (!i) throw new Error('expected'); } finally { active--; finished++; } })).rejects.toThrow('expected');
  expect(max).toBeLessThanOrEqual(3); expect(active).toBe(0); expect(finished).toBe(3);
});
test('measurements report percentiles and error/status counts without keeping an unbounded history', () => {
  const metrics = new Measurements(); for (let i = 1; i <= 100; i++) metrics.observe('http', i, i > 90 ? '503' : '200', i > 90);
  expect(metrics.snapshot(10).http).toMatchObject({ count: 100, errors: 10, p50Ms: 50, p95Ms: 95, p99Ms: 99, throughputPerSecond: 10 });
  for (let i = 0; i < 10_000; i++) metrics.observe('http', 1, '200'); expect(metrics.snapshot(10).http?.sampleCount).toBe(8192);
});
