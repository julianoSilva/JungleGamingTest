import 'reflect-metadata';
import { afterAll, beforeAll, expect, test, describe } from 'bun:test';
import { request as httpRequest } from 'node:http';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import { AppModule } from '../../src/app.module';
import { createTestDatabase } from './test-database';
import { fixtureAuthorization, fixtureIssuer, fixtureJwks } from '../auth/signed-fixture';

describe.skipIf(!process.env.TEST_DATABASE_URL)('Default HTTP authentication boundary', () => {
  let app: INestApplication; let fixture: Awaited<ReturnType<typeof createTestDatabase>>; let base: string; let requests = 0;
  const jwks = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() { requests++; return Response.json(fixtureJwks); } }); jwks.unref();
  beforeAll(async () => {
    fixture = await createTestDatabase(); const previous = { ...process.env };
    try {
      process.env.DATABASE_URL = fixture.url; process.env.AUTH_ISSUER = fixtureIssuer; process.env.AUTH_JWKS_URI = `${jwks.url.origin}/jwks`;
      app = await NestFactory.create(AppModule, { logger: false }); await app.listen(0, '127.0.0.1'); base = await app.getUrl();
    } finally { for (const key of ['DATABASE_URL', 'AUTH_ISSUER', 'AUTH_JWKS_URI']) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; } }
  }, 30000);
  afterAll(async () => { await app?.close(); jwks.stop(true); await fixture?.dispose(); });
  test('every business/metrics route denies anonymous callers before effects and preserves safe correlation', async () => {
    const routes = [['POST', '/wallets'], ['GET', '/wallets/id'], ['GET', '/wallets/id/ledger'], ['POST', '/wallets/id/reconciliation'],
      ['POST', '/wagering/transactions'], ['GET', '/wagering/transactions/id'], ['GET', '/providers/provider-a/wagering/transactions/id'], ['GET', '/metrics']];
    for (const [method, path] of routes) {
      const response = await fetch(`${base}${path}`, { method: method!, headers: { 'X-Correlation-Id': 'auth-denial-test', 'Content-Type': 'application/json' }, ...(method === 'POST' ? { body: '{}' } : {}) });
      expect(response.status).toBe(401); expect(response.headers.get('www-authenticate')).toBe('Bearer'); expect(response.headers.get('x-correlation-id')).toBe('auth-denial-test');
      expect(await response.json()).toEqual({ statusCode: 401, code: 'AUTHENTICATION_REQUIRED', message: 'Valid bearer authentication is required' });
    }
    for (const table of ['wallets', 'wager_transactions', 'wallet_ledger_entries', 'inbox_messages', 'outbox_messages']) expect((await fixture.client.query(`SELECT count(*) FROM wagering.${table}`)).rows[0].count).toBe('0');
    expect(requests).toBe(0);
  });
  test('only explicit health routes are public, with no key-service dependency', async () => {
    expect((await fetch(`${base}/health/live`)).status).toBe(200);
    const ready = await fetch(`${base}/health/ready`); expect([200, 503]).toContain(ready.status); expect(requests).toBe(0);
  });
  test('valid access token reaches the handler and cached keys are reused', async () => {
    const header = await fixtureAuthorization();
    const response = await fetch(`${base}/wallets`, { method: 'POST', headers: { Authorization: header, 'Content-Type': 'application/json' }, body: JSON.stringify({ playerId: crypto.randomUUID(), initialBalance: { amount: '0', currency: 'BRL' } }) });
    expect(response.status).toBe(201); const wallet = await response.json() as { id: string }; const before = requests;
    expect((await fetch(`${base}/wallets/${wallet.id}`, { headers: { Authorization: header } })).status).toBe(200); expect(requests).toBe(before);
  });
  test('duplicate and malformed authorization headers cannot bypass the guard', async () => {
    const authorization = await fixtureAuthorization();
    for (const value of ['Basic secret', 'Bearer invalid', `${authorization}, ${authorization}`]) expect((await fetch(`${base}/metrics`, { headers: { Authorization: value } })).status).toBe(401);
    const status = await new Promise<number>((resolve, reject) => {
      const request = httpRequest(new URL('/metrics', base), { headers: ['Host', new URL(base).host, 'Authorization', authorization, 'Authorization', authorization] }, response => { response.resume(); resolve(response.statusCode!); }); request.on('error', reject); request.end();
    }); expect(status).toBe(401);
  });
});
