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
import { shortLivedProviderToken, rotateSigningKey, unprivilegedProviderToken } from '../tests/auth/keycloak-security';
import { decodeJwt, decodeProtectedHeader } from 'jose';
import { JwtAuthenticator } from '../src/modules/auth/infrastructure/jwt-authenticator';
import { loadAuthEnvironment } from '../src/modules/auth/auth-environment';

if (process.argv.length > 2) {
  if (process.argv.length !== 3 || process.argv[2] !== '--help') throw new Error('Use test:auth:http with no arguments');
  console.log('Real Keycloak authentication/isolation, expiry, issuer/audience, rotation/retirement, restart and key-service outage acceptance.'); process.exit(0);
}
const secret = crypto.randomUUID(); const credentials = { providerA: crypto.randomUUID(), providerB: crypto.randomUUID(), monitor: crypto.randomUUID(), viewer: crypto.randomUUID(), manager: crypto.randomUUID(), redirectUri: 'http://127.0.0.1:8400/callback' };
const docker = new IsolatedDockerProject('acceptance', new URL('../tests/auth/compose.yaml', import.meta.url), {
  KEYCLOAK_PUBLIC_URL: 'http://localhost:8080', KEYCLOAK_DB_PASSWORD: secret, KEYCLOAK_ADMIN_USERNAME: 'auth07-admin', KEYCLOAK_ADMIN_PASSWORD: secret,
});
const directory = new URL('../.auth-infra/', import.meta.url); await mkdir(directory, { recursive: true });
const checks: string[] = []; const report: Record<string, unknown> = { phase: 'AUTH-07', project: docker.name, startedAt: new Date().toISOString(), checks };
const apps: INestApplication[] = []; let db: Client | undefined; let proxy: ReturnType<typeof Bun.serve> | undefined; let created = false;
let available = true; let keyRequests = 0;
try {
  created = true; console.log(`Starting isolated AUTH-07 project ${docker.name}`);
  await docker.compose(['up', '-d', '--wait', '--wait-timeout', '240', 'keycloak'], 300000);
  let keycloak = await docker.endpoint((await docker.ids('keycloak'))[0]!, 8080);
  const admin = new KeycloakAdmin(keycloak, 'auth07-admin', secret);
  await provisionKeycloak(admin, credentials);
  const pg = await docker.endpoint((await docker.ids('postgres'))[0]!, 5432);
  const databaseUrl = `postgresql://wagering:wagering@127.0.0.1:${new URL(pg).port}/wagering`;
  db = new Client({ connectionString: databaseUrl }); await db.connect();
  for (const name of (await readdir(new URL('../migrations/', import.meta.url))).filter(name => name.endsWith('.up.sql')).sort()) await db.query(await Bun.file(new URL(`../migrations/${name}`, import.meta.url)).text());
  proxy = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch() {
    keyRequests++;
    if (!available) return new Response('unavailable', { status: 503 });
    try { return await fetch(`${keycloak}/realms/wagering/protocol/openid-connect/certs`, { signal: AbortSignal.timeout(1500) }); }
    catch { return new Response('unavailable', { status: 503 }); }
  } });
  async function application(authOverrides: Record<string, string> = {}) {
    const overrides = { DATABASE_URL: databaseUrl, SQS_ENDPOINT: 'http://127.0.0.1:1', AWS_REGION: 'us-east-1', AWS_ACCESS_KEY_ID: 'test', AWS_SECRET_ACCESS_KEY: 'test',
      AUTH_ISSUER: 'http://localhost:8080/realms/wagering', AUTH_AUDIENCE: 'wagering-api', AUTH_JWKS_URI: `${proxy!.url.origin}/jwks`, AUTH_PROVIDER_CLIENTS: '{"provider-a":"provider-a","provider-b":"provider-b"}', ...authOverrides };
    const previous = { ...process.env };
    try { Object.assign(process.env, overrides); const app = await NestFactory.create(AppModule, { logger: false }); apps.push(app); await app.listen(0, '127.0.0.1'); return await app.getUrl(); }
    finally { for (const key of Object.keys(overrides)) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; } }
  }
  let base = await application();
  const request = (path: string, token?: string, method = 'GET', body?: unknown, target = base, key?: string) => fetch(`${target}${path}`, {
    method, headers: { 'Content-Type': 'application/json', 'X-Correlation-Id': 'auth07-verification', ...(key ? { 'Idempotency-Key': key } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10000) });
  // Compare every stored field, not just row counts: denied requests must not alter existing balances/results.
  const snapshot = async () => (await db!.query(`SELECT
    (SELECT COALESCE(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text),'[]') FROM wagering.wallets t) AS wallets,
    (SELECT COALESCE(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text),'[]') FROM wagering.wager_transactions t) AS transactions,
    (SELECT COALESCE(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text),'[]') FROM wagering.wallet_ledger_entries t) AS ledger,
    (SELECT COALESCE(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text),'[]') FROM wagering.inbox_messages t) AS inbox,
    (SELECT COALESCE(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text),'[]') FROM wagering.outbox_messages t) AS outbox`)).rows;
  const empty = await snapshot();
  for (const [method, path] of [['POST', '/wallets'], ['GET', '/wallets/id'], ['GET', '/wallets/id/ledger'], ['POST', '/wallets/id/reconciliation'],
    ['POST', '/wagering/transactions'], ['GET', '/wagering/transactions/id'], ['GET', '/providers/provider-a/wagering/transactions/id'], ['GET', '/metrics']]) {
    const response = await request(path!, undefined, method!, method === 'POST' ? {} : undefined); assert.equal(response.status, 401);
    assert.equal(response.headers.get('WWW-Authenticate'), 'Bearer'); assert.equal(response.headers.get('X-Correlation-Id'), 'auth07-verification');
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
  const deniedSubmission = async (token: string, status: 401 | 403, target = base) => {
    const before = await snapshot();
    const response = await request('/wagering/transactions', token, 'POST', { ...body, externalTransactionId: crypto.randomUUID() }, target, crypto.randomUUID());
    assert.equal(response.status, status);
    assert.equal((await response.json() as { code: string }).code, status === 401 ? 'AUTHENTICATION_REQUIRED' : 'ACCESS_DENIED');
    assert.deepEqual(await snapshot(), before);
  };
  for (const auth of [{ AUTH_ISSUER: 'http://localhost:8080/realms/other' }, { AUTH_AUDIENCE: 'other-api' }]) {
    // The signature/JWKS remain real and trusted: only the configured issuer/audience differs.
    const mismatched = await application(auth);
    await deniedSubmission(provider.access_token, 401, mismatched);
    await apps.pop()!.close();
  }
  checks.push('real correctly signed token fails issuer and audience mismatch checks through actual HTTP guards with unchanged stored state');
  await deniedSubmission(await unprivilegedProviderToken(admin, keycloak, credentials.providerA), 403);
  checks.push('new real provider token without application roles is denied before financial admission');
  const short = await shortLivedProviderToken(admin, keycloak, credentials.providerA);
  assert.equal((await request(`/wallets/${wallet.id}`, short.token)).status, 200);
  await Bun.sleep(Math.max(0, (short.expiresAt + 6) * 1000 - Date.now()));
  await deniedSubmission(short.token, 401);
  checks.push('actual Keycloak-issued short-lived token authenticates before expiry and fails after expiry plus production clock tolerance without effects');
  const beforeImpersonation = await snapshot();
  assert.equal((await request('/wagering/transactions', provider.access_token, 'POST', { ...body, providerId: 'provider-b' }, base, crypto.randomUUID())).status, 403);
  const unknownWallet = await request(`/wallets/${crypto.randomUUID()}`, provider.access_token);
  assert.equal(unknownWallet.status, 403);
  assert.deepEqual(await snapshot(), beforeImpersonation);
  checks.push('body provider impersonation and nonexistent-wallet disclosure are denied for a real provider without stored-state changes');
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
  const stable = await snapshot();
  const rotation = await rotateSigningKey(admin);
  assert.equal(decodeProtectedHeader(provider.access_token).kid, rotation.oldKid);
  const rotated = await exchangeToken(keycloak, { grant_type: 'client_credentials', client_id: 'provider-a', client_secret: credentials.providerA });
  assert.equal(decodeProtectedHeader(rotated.access_token).kid, rotation.newKid);
  const rotatedClaims = decodeJwt(rotated.access_token);
  assert.equal(rotatedClaims.exp! - rotatedClaims.iat!, 300, 'Temporary expiry-test lifetime must be restored');
  await Bun.sleep(5100); // Production unknown-kid refresh cooldown, not a disabled cache.
  assert.equal((await request(`/wallets/${wallet.id}`, rotated.access_token)).status, 200);
  assert.equal((await request(`/wallets/${wallet.id}`, provider.access_token)).status, 200);
  assert.deepEqual(await snapshot(), stable);
  checks.push('real Keycloak RSA rotation selects a new signing key, refreshes production HTTP JWKS and preserves old/new token overlap');
  const bounded = new JwtAuthenticator(loadAuthEnvironment({ AUTH_ISSUER: 'http://localhost:8080/realms/wagering',
    AUTH_JWKS_URI: `${proxy.url.origin}/jwks` }), { cacheMaxAge: 200, cooldownDuration: 0, timeoutDuration: 500 });
  report.stage = 'real-jwks-cache-prime';
  await bounded.authenticate(rotated.access_token);
  report.stage = 'real-jwks-cache-expired-outage';
  available = false; await Bun.sleep(250);
  await assert.rejects(bounded.authenticate(rotated.access_token), { code: 'AUTHENTICATION_UNAVAILABLE' });
  available = true; await Bun.sleep(1100);
  report.stage = 'real-jwks-cache-recovery';
  await bounded.authenticate(rotated.access_token);
  checks.push('real Keycloak JWKS uses no stale-cache outage fallback; bounded constructor-only cache test recovers after failure cooldown');
  report.stage = 'real-key-retirement';
  await rotation.retireOld();
  assert.equal((await request(`/wallets/${wallet.id}`, provider.access_token)).status, 200); // Bounded warm-cache semantics.
  const retired = await application();
  await deniedSubmission(provider.access_token, 401, retired);
  assert.equal((await request(`/wallets/${wallet.id}`, rotated.access_token, 'GET', undefined, retired)).status, 200);
  assert.deepEqual(await snapshot(), stable);
  checks.push('retiring real old signing key denies it on a fresh API while a trusted warm cache remains bounded; current key stays valid');
  report.stage = 'real-keycloak-stop';
  await docker.compose(['stop', 'keycloak'], 60000);
  const requestsBeforeStop = keyRequests;
  assert.equal((await request(`/wallets/${wallet.id}`, rotated.access_token)).status, 200);
  assert.equal(keyRequests, requestsBeforeStop);
  const stopped = await application();
  const stoppedResponse = await request('/wagering/transactions', rotated.access_token, 'POST', body, stopped, crypto.randomUUID());
  assert.equal(stoppedResponse.status, 503);
  assert.equal((await stoppedResponse.json() as { code: string }).code, 'AUTHENTICATION_UNAVAILABLE');
  assert.deepEqual(await snapshot(), stable);
  assert.equal((await request('/health/live', undefined, 'GET', undefined, stopped)).status, 200);
  checks.push('actual Keycloak shutdown preserves known warm-key validation but cold API fails closed without effects and liveness remains public');
  report.stage = 'real-keycloak-restart';
  await docker.compose(['up', '-d', '--wait', '--wait-timeout', '240', 'keycloak'], 300000);
  // Docker may allocate a new random published port when restarting the stopped container.
  keycloak = await docker.endpoint((await docker.ids('keycloak'))[0]!, 8080);
  await Bun.sleep(1100);
  const afterRestart = await exchangeToken(keycloak, { grant_type: 'client_credentials', client_id: 'provider-a', client_secret: credentials.providerA });
  assert.equal(decodeProtectedHeader(afterRestart.access_token).kid, rotation.newKid);
  assert.equal((await request(`/wallets/${wallet.id}`, afterRestart.access_token, 'GET', undefined, stopped)).status, 200);
  assert.deepEqual(await snapshot(), stable);
  checks.push('Keycloak restart persists rotated signing keys, client configuration and provider grant usability');
  report.stage = 'api-recreation';
  await apps.shift()!.close(); base = await application();
  const beforeRestartReplay = await snapshot();
  const restartReplay = await request('/wagering/transactions', afterRestart.access_token, 'POST', body, base, body.externalTransactionId);
  assert.equal(restartReplay.status, 200);
  assert.equal((await restartReplay.json() as { idempotentReplay: boolean }).idempotentReplay, true);
  assert.deepEqual(await snapshot(), beforeRestartReplay);
  await deniedSubmission(provider.access_token, 401);
  checks.push('API recreation reloads current signing keys and wallet grants, preserves saved replay without writes and rejects retired old key');
  report.status = 'passed'; report.keyRequests = keyRequests;
  report.stage = 'complete';
  report.finalCounts = Object.fromEntries(Object.entries((await snapshot())[0]).map(([table, rows]) => [table, (rows as unknown[]).length]));
  report.scope = 'AUTH-07 real Keycloak HTTP security acceptance, rotation, retirement, restart and key-service outage. Live AWS IAM verification is explicitly deferred; complete local demonstration remains AUTH-08.';
  console.log(`AUTH-07 HTTP passed: ${checks.length} checks`);
} catch (error) { report.status = 'failed'; report.error = error instanceof Error ? error.message : 'HTTP authentication verification failed'; console.error('AUTH-07 verification failed; inspect the sanitized report.'); process.exitCode = 1; }
finally {
  try { await Promise.allSettled(apps.map(app => app.close())); proxy?.stop(true); await db?.end();
    if (created) await Bun.write(new URL(`${docker.name}-http.log`, directory), await docker.compose(['logs', '--no-color'])); }
  finally { try { if (created) { await docker.cleanup(); report.cleanedUp = true; } }
    finally { report.finishedAt = new Date().toISOString(); await Bun.write(new URL(`${docker.name}-http.json`, directory), JSON.stringify(report, null, 2) + '\n'); } }
}
