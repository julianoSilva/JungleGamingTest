import { expect, test } from 'bun:test';
import { JsonOperationalLogger, safeErrorCode, withLogContext } from '../../src/shared/infrastructure/observability/logger';
import { NestOperationalLogger } from '../../src/shared/infrastructure/observability/nest-logger';
import { fileURLToPath } from 'node:url';

test('JSON records use fixed metadata, null identities and an allowlist that drops financial/secrets fields', () => {
  const lines: string[] = []; const log = new JsonOperationalLogger(line => lines.push(line));
  log.log('info', 'wager_committed', { timestamp: 'forged', service: 'forged', event: 'forged', balance: 'secret-money',
    amount: 'secret-money', Authorization: 'secret-token', payload: { secret: true }, password: 'secret-password',
    idempotencyKey: 'secret-key', error: new Error('secret-sql'), checkedEntries: 3, status: 'PROCESSED' });
  expect(lines).toHaveLength(1); const record = JSON.parse(lines[0]!);
  expect(record).toMatchObject({ level: 'info', event: 'wager_committed', service: 'api', correlationId: null, messageId: null,
    transactionId: null, walletId: null, providerId: null, checkedEntries: 3, status: 'PROCESSED' });
  expect(record.timestamp).toMatch(/^\d{4}-.*Z$/); expect(lines[0]).not.toContain('secret'); expect(lines[0]).not.toContain('forged');
});
test('identifiers are bounded and cannot inject lines or JSON fields', () => {
  const lines: string[] = []; const log = new JsonOperationalLogger(line => lines.push(line));
  log.log('warn', 'processing_failed', { correlationId: 'line\nnext\r\t', walletId: 'x'.repeat(1000), code: 'raw-sensitive-error', attempt: NaN });
  const record = JSON.parse(lines[0]!); expect(record.correlationId).toBe('line_next__'); expect(record.walletId).toHaveLength(200);
  expect(record.code).toBe('UNKNOWN_ERROR'); expect(record).not.toHaveProperty('attempt'); expect(lines[0]).not.toContain('\n');
});
test('overlapping asynchronous scopes preserve identities and restore the parent context', async () => {
  const lines: string[] = []; const log = new JsonOperationalLogger(line => lines.push(line));
  await Promise.all(Array.from({ length: 20 }, (_, index) => withLogContext({ service: 'worker', correlationId: `c-${index}`, messageId: `m-${index}` }, async () => {
    await Bun.sleep(index % 3); log.log('info', 'sqs_acknowledged', { transactionId: `t-${index}` });
  })));
  for (const line of lines) { const record = JSON.parse(line); expect(record.correlationId).toBe(record.transactionId.replace('t-', 'c-')); expect(record.messageId).toBe(record.transactionId.replace('t-', 'm-')); expect(record.service).toBe('worker'); }
  log.log('info', 'service_started'); expect(JSON.parse(lines.at(-1)!)).toHaveProperty('correlationId', null);
});
test('both sink failures and malicious field getters cannot escape the logger', () => {
  const fallback: string[] = [];
  const log = new JsonOperationalLogger(() => { throw new Error('sink secret'); }, line => fallback.push(line));
  expect(() => log.log('info', 'wager_committed')).not.toThrow(); expect(fallback[0]).toContain('observability_failed'); expect(fallback[0]).not.toContain('secret');
  const broken = new JsonOperationalLogger(() => { throw new Error(); }, () => { throw new Error(); });
  expect(() => broken.log('info', 'wager_committed')).not.toThrow();
  const fields = Object.defineProperty({}, 'correlationId', { get() { throw new Error('secret'); } });
  expect(() => log.log('info', 'wager_committed', fields)).not.toThrow();
});
test('error classification never falls back to arbitrary exception names/messages', () => {
  expect(safeErrorCode(Object.assign(new Error('SELECT secret'), { name: 'secret-name' }))).toBe('UNKNOWN_ERROR');
  expect(safeErrorCode({ code: '40001', message: 'SQL secret' })).toBe('40001'); expect(safeErrorCode({ code: 'secret' })).toBe('UNKNOWN_ERROR');
  // Framework logging accepts raw Nest messages without inspecting/serializing their content.
  expect(() => new NestOperationalLogger('worker').error({ get code() { throw new Error('secret'); } })).not.toThrow();
});

test('known pool acquisition timeout has a safe diagnostic code without exposing SQL or credentials', () => {
  const error = Object.assign(new Error('SELECT secret; postgresql://private'), { name: 'KnexTimeoutError' });
  expect(safeErrorCode(error)).toBe('DATABASE_POOL_TIMEOUT');
  const lines: string[] = []; const log = new JsonOperationalLogger(line => lines.push(line));
  log.log('error', 'processing_failed', { code: safeErrorCode(error), transient: true });
  expect(JSON.parse(lines[0]!)).toMatchObject({ code: 'DATABASE_POOL_TIMEOUT', transient: true });
  expect(lines[0]).not.toContain('secret'); expect(lines[0]).not.toContain('private');
});

test.each(['main', 'worker'])('%s bootstrap reports invalid configuration without exposing connection input', async entry => {
  const child = Bun.spawn([process.execPath, fileURLToPath(new URL(`../../src/${entry}.ts`, import.meta.url))], {
    env: { ...process.env, DATABASE_URL: 'private-bootstrap-connection' }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(code).toBe(1); expect(stdout + stderr).not.toContain('private-bootstrap-connection');
  const lines = stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  expect(lines).toEqual(expect.arrayContaining([expect.objectContaining({ event: 'processing_failed', stage: 'bootstrap', service: entry === 'worker' ? 'worker' : 'api' })]));
});
