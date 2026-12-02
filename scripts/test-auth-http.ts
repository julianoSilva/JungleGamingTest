import 'reflect-metadata';
import assert from 'node:assert/strict';
import { mkdir, readdir } from 'node:fs/promises';
import { Client } from 'pg';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module';
import { IsolatedDockerProject } from './lib/isolated-docker-project';
import { KeycloakAdmin } from './lib/keycloak-admin';
import { provisionKeycloak } from './lib/provision-keycloak';
import { exchangeToken } from './lib/keycloak-token';
import { operatorLogin } from '../tests/auth/realm-flow';
import { updateProviderWalletAccess } from './lib/provider-wallet-access';

if (process.argv.length > 2) {
  if (process.argv.length !== 3 || process.argv[2] !== '--help') throw new Error('Use test:auth:http with no arguments');
  console.log('Real Keycloak access tokens through the actual AppModule guard, public health, no-effect denials and warm/cold key-service outages.'); process.exit(0);
}
const secret = crypto.randomUUID(); const credentials = { providerA: crypto.randomUUID(), providerB: crypto.randomUUID(), monitor: crypto.randomUUID(), viewer: crypto.randomUUID(), manager: crypto.randomUUID(), redirectUri: 'http://127.0.0.1:8400/callback' };
const docker = new IsolatedDockerProject('acceptance', new URL('../tests/auth/compose.yaml', import.meta.url), {
  KEYCLOAK_PUBLIC_URL: 'http://localhost:8080', KEYCLOAK_DB_PASSWORD: secret, KEYCLOAK_ADMIN_USERNAME: 'auth04-admin', KEYCLOAK_ADMIN_PASSWORD: secret,
});
const directory = new URL('../.auth-infra/', import.meta.url); await mkdir(directory, { recursive: true });
const checks: string[] = []; const report: Record<string, unknown> = { phase: 'AUTH-05', project: docker.name, startedAt: new Date().toISOString(), checks };
const apps: INestApplication[] = []; let db: Client | undefined; let proxy: ReturnType<typeof Bun.serve> | undefined; let created = false;
let available = true; let keyRequests = 0;
try {
  created = true; console.log(`Starting isolated AUTH-04 project ${docker.name}`);
  await docker.compose(['up', '-d', '--wait', '--wait-timeout', '240', 'keycloak'], 300000);
  const keycloak = await docker.endpoint((await docker.ids('keycloak'))[0]!, 8080);
  await provisionKeycloak(new KeycloakAdmin(keycloak, 'auth04-admin', secret), credentials);
  const pg = await docker.endpoint((await docker.ids('postgres'))[0]!, 5432);
  const databaseUrl = `postgresql://wagering:wagering@127.0.0.1:${new URL(pg).port}/wagering`;
  db = new Client({ connectionString: databaseUrl }); await db.connect();
  for (const name of (await readdir(new URL('../migrations/', import.meta.url))).filter(name => name.endsWith('.up.sql')).sort()) await db.query(await Bun.file(new URL(`../migrations/${name}`, import.meta.url)).text());
  proxy = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch() {
    keyRequests++;
    if (!available) return new Response('unavailable', { status: 503 });
    return fetch(`${keycloak}/realms/wagering/protocol/openid-connect/certs`, { signal: AbortSignal.timeout(1500) });
  } });
  async function application() {
    const overrides = { DATABASE_URL: databaseUrl, SQS_ENDPOINT: 'http://127.0.0.1:1', AWS_REGION: 'us-east-1', AWS_ACCESS_KEY_ID: 'test', AWS_SECRET_ACCESS_KEY: 'test',
      AUTH_ISSUER: 'http://localhost:8080/realms/wagering', AUTH_AUDIENCE: 'wagering-api', AUTH_JWKS_URI: `${proxy!.url.origin}/jwks`, AUTH_PROVIDER_CLIENTS: '{"provider-a":"provider-a","provider-b":"provider-b"}' };
    const previous = { ...process.env };
    try { Object.assign(process.env, overrides); const app = await NestFactory.create(AppModule, { logger: false }); apps.push(app); await app.listen(0, '127.0.0.1'); return await app.getUrl(); }
    finally { for (const key of Object.keys(overrides)) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; } }
  }
  const base = await application();
  const request = (path: string, token?: string, method = 'GET', body?: unknown, target = base, key?: string) => fetch(`${target}${path}`, {
    method, headers: { 'Content-Type': 'application/json', 'X-Correlation-Id': 'auth04-verification', ...(key ? { 'Idempotency-Key': key } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10000) });
  const snapshot = async () => (await db!.query(`SELECT (SELECT count(*) FROM wagering.wallets) AS wallets,
    (SELECT count(*) FROM wagering.wager_transactions) AS transactions,(SELECT count(*) FROM wagering.wallet_ledger_entries) AS ledger,
    (SELECT count(*) FROM wagering.inbox_messages) AS inbox,(SELECT count(*) FROM wagering.outbox_messages) AS outbox`)).rows;
  const empty = await snapshot();
  for (const [method, path] of [['POST', '/wallets'], ['GET', '/wallets/id'], ['GET', '/wallets/id/ledger'], ['POST', '/wallets/id/reconciliation'],
    ['POST', '/wagering/transactions'], ['GET', '/wagering/transactions/id'], ['GET', '/providers/provider-a/wagering/transactions/id'], ['GET', '/metrics']]) {
    const response = await request(path!, undefined, method!, method === 'POST' ? {} : undefined); assert.equal(response.status, 401);
    assert.equal(response.headers.get('WWW-Authenticate'), 'Bearer'); assert.equal(response.headers.get('X-Correlation-Id'), 'auth04-verification');
    assert.equal((await response.json() as { code: string }).code, 'AUTHENTICATION_REQUIRED');
  }
  assert.deepEqual(await snapshot(), empty); assert.equal(keyRequests, 0); checks.push('all eight protected business/metrics routes deny missing tokens with zero financial effects and preserved correlation');
  assert.equal((await request('/health/live')).status, 200);
  const ready = await request('/health/ready'); assert.equal(ready.status, 503); assert.equal((await ready.json() as { status: string }).status, 'not_ready');
  assert.equal(keyRequests, 0); checks.push('both health endpoints remain public and independent of identity keys');
  const manager = await (await operatorLogin(keycloak, credentials.redirectUri, 'operator-manager', credentials.manager)).complete();
  const createdWallet = await request('/wallets', manager.access_token, 'POST', { playerId: crypto.randomUUID(), initialBalance: { amount: '1.00', currency: 'BRL' } });
  assert.equal(createdWallet.status, 201); const wallet = await createdWallet.json() as { id: string; playerId: string };
  assert.equal((await request(`/wallets/${wallet.id}`, manager.access_token)).status, 200);
  const provider = await exchangeToken(keycloak, { grant_type: 'client_credentials', client_id: 'provider-a', client_secret: credentials.providerA });
  const initial = await snapshot();
  assert.equal((await request(`/wallets/${wallet.id}`, provider.access_token)).status, 403); assert.deepEqual(await snapshot(), initial);
  await updateProviderWalletAccess(databaseUrl, ['provider-a', 'provider-b'], 'grant', 'provider-a', wallet.id);
  checks.push('real provider token has no implicit wallet access; explicit trusted grant enables access without financial changes');
  assert.equal((await request(`/wallets/${wallet.id}`, provider.access_token)).status, 200);
  const monitor = await exchangeToken(keycloak, { grant_type: 'client_credentials', client_id: 'wagering-monitor', client_secret: credentials.monitor });
  assert.equal((await request('/metrics', monitor.access_token)).status, 200);
  checks.push('real operator PKCE, provider and monitor access tokens authenticate against configured Keycloak JWKS and reach handlers');
  const viewer = await (await operatorLogin(keycloak, credentials.redirectUri, 'operator-viewer', credentials.viewer)).complete();
  const beforePermissionDenials = await snapshot();
  for (const response of [await request('/wallets', provider.access_token, 'POST', {}), await request(`/wallets/${wallet.id}/ledger`, provider.access_token),
    await request('/metrics', provider.access_token), await request(`/wallets/${wallet.id}`, monitor.access_token),
    await request('/wallets', viewer.access_token, 'POST', {}), await request('/wagering/transactions', manager.access_token, 'POST', {})]) {
    assert.equal(response.status, 403); assert.equal((await response.json() as { code: string }).code, 'ACCESS_DENIED');
  }
  assert.deepEqual(await snapshot(), beforePermissionDenials); checks.push('real caller permissions reject provider administration, viewer funding, operator impersonation and monitor financial access without effects');
  const body = { providerId: 'provider-a', externalTransactionId: crypto.randomUUID(), walletId: wallet.id, playerId: wallet.playerId, roundId: 'auth05', gameId: 'auth05', kind: 'WIN', money: { amount: '1.00', currency: 'BRL' } };
  const submitted = await request('/wagering/transactions', provider.access_token, 'POST', body, base, body.externalTransactionId); assert.equal(submitted.status, 200);
  const saved = await submitted.json() as { transactionId: string };
  const second = await exchangeToken(keycloak, { grant_type: 'client_credentials', client_id: 'provider-b', client_secret: credentials.providerB });
  await updateProviderWalletAccess(databaseUrl, ['provider-a', 'provider-b'], 'grant', 'provider-b', wallet.id);
  const beforeIsolation = await snapshot();
  assert.equal((await request(`/wallets/${wallet.id}`, second.access_token)).status, 200);
  for (const response of [await request(`/wagering/transactions/${saved.transactionId}`, second.access_token),
    await request(`/providers/provider-a/wagering/transactions/${body.externalTransactionId}`, second.access_token),
    await request('/wagering/transactions', second.access_token, 'POST', { ...body, providerId: 'provider-b' }, base, body.externalTransactionId)]) assert.equal(response.status, 403);
  const replay = await request('/wagering/transactions', provider.access_token, 'POST', body, base, body.externalTransactionId);
  assert.equal(replay.status, 200); assert.equal((await replay.json() as { idempotentReplay: boolean }).idempotentReplay, true);
  assert.deepEqual(await snapshot(), beforeIsolation); checks.push('two real provider identities share a balance grant without sharing transaction lookup or global-key replay access');
  await updateProviderWalletAccess(databaseUrl, ['provider-a', 'provider-b'], 'revoke', 'provider-a', wallet.id);
  for (const response of [await request(`/wallets/${wallet.id}`, provider.access_token), await request(`/wagering/transactions/${saved.transactionId}`, provider.access_token),
    await request(`/providers/provider-a/wagering/transactions/${body.externalTransactionId}`, provider.access_token),
    await request('/wagering/transactions', provider.access_token, 'POST', body, base, body.externalTransactionId)]) assert.equal(response.status, 403);
  assert.deepEqual(await snapshot(), beforeIsolation); await updateProviderWalletAccess(databaseUrl, ['provider-a', 'provider-b'], 'grant', 'provider-a', wallet.id);
  checks.push('revoking real provider wallet access blocks reads and exact replay without altering accepted work');
  const beforeDenied = await snapshot();
  assert.ok(manager.id_token);
  assert.equal((await request(`/wallets/${wallet.id}`, manager.id_token)).status, 401);
  const pieces = provider.access_token.split('.'); pieces[2] = `${pieces[2]![0] === 'a' ? 'b' : 'a'}${pieces[2]!.slice(1)}`;
  const tampered = await request('/wallets', pieces.join('.'), 'POST', {}); assert.equal(tampered.status, 401);
  const deniedText = await tampered.text(); assert.ok(!deniedText.includes(provider.access_token)); assert.ok(!deniedText.includes(credentials.providerA));
  assert.deepEqual(await snapshot(), beforeDenied); checks.push('real ID token and tampered access token are rejected without effects or credential disclosure');
  const warmRequests = keyRequests; available = false;
  assert.equal((await request(`/wallets/${wallet.id}`, provider.access_token)).status, 200); assert.equal(keyRequests, warmRequests);
  const cold = await application();
  const unavailable = await request('/wagering/transactions', provider.access_token, 'POST', { ...body, externalTransactionId: crypto.randomUUID() }, cold, crypto.randomUUID()); assert.equal(unavailable.status, 503);
  assert.equal((await unavailable.json() as { code: string }).code, 'AUTHENTICATION_UNAVAILABLE');
  assert.deepEqual(await snapshot(), beforeDenied);
  assert.equal((await request('/health/live', undefined, 'GET', undefined, cold)).status, 200);
  checks.push('warm trusted keys continue validation during outage; cold key lookup returns sanitized 503 with no effects; liveness stays public');
  available = true; await Bun.sleep(1100);
  assert.equal((await request(`/wallets/${wallet.id}`, provider.access_token, 'GET', undefined, cold)).status, 200);
  checks.push('key-service recovery restores authentication after bounded failure cooldown');
  report.status = 'passed'; report.keyRequests = keyRequests; report.finalCounts = await snapshot();
  report.scope = 'AUTH-05 caller/resource permissions and real identity isolation. Broker trust remains AUTH-06; complete rotation/outage acceptance remains AUTH-07.';
  console.log(`AUTH-05 HTTP passed: ${checks.length} checks`);
} catch (error) { report.status = 'failed'; report.error = error instanceof Error ? error.message : 'HTTP authentication verification failed'; console.error('AUTH-04 verification failed; inspect the sanitized report.'); process.exitCode = 1; }
finally {
  try { await Promise.allSettled(apps.map(app => app.close())); proxy?.stop(true); await db?.end();
    if (created) await Bun.write(new URL(`${docker.name}-http.log`, directory), await docker.compose(['logs', '--no-color'])); }
  finally { try { if (created) { await docker.cleanup(); report.cleanedUp = true; } }
    finally { report.finishedAt = new Date().toISOString(); await Bun.write(new URL(`${docker.name}-http.json`, directory), JSON.stringify(report, null, 2) + '\n'); } }
}
