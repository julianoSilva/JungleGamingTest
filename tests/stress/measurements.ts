export class Measurements {
  private readonly groups = new Map<string, { count: number; errors: number; totalMs: number; maxMs: number; samples: number[]; statuses: Record<string, number> }>();
  private state = 12345;
  observe(channel: string, ms: number, status: string, error = false) {
    const item = this.groups.get(channel) ?? { count: 0, errors: 0, totalMs: 0, maxMs: 0, samples: [], statuses: {} };
    item.count++; item.errors += Number(error); item.totalMs += ms; item.maxMs = Math.max(item.maxMs, ms); item.statuses[status] = (item.statuses[status] ?? 0) + 1;
    if (item.samples.length < 8192) item.samples.push(ms);
    else { this.state = (Math.imul(this.state, 1664525) + 1013904223) >>> 0; const index = this.state % item.count; if (index < item.samples.length) item.samples[index] = ms; }
    this.groups.set(channel, item);
  }
  snapshot(seconds: number) {
    return Object.fromEntries([...this.groups].map(([channel, item]) => {
      const samples = [...item.samples].sort((a, b) => a - b); const percentile = (p: number) => samples[Math.max(0, Math.ceil(samples.length * p) - 1)] ?? 0;
      return [channel, { count: item.count, errors: item.errors, statuses: item.statuses, throughputPerSecond: item.count / Math.max(seconds, .001),
        meanMs: item.totalMs / item.count, maxMs: item.maxMs, p50Ms: percentile(.5), p95Ms: percentile(.95), p99Ms: percentile(.99), sampleCount: samples.length }];
    }));
  }
}
