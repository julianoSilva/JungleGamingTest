import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { IsolatedDockerProject } from './lib/isolated-docker-project';
import { KeycloakAdmin } from './lib/keycloak-admin';
import { provisionKeycloak } from './lib/provision-keycloak';
import { exchangeToken } from './lib/keycloak-token';
import { signedClaims, operatorLogin } from '../tests/auth/realm-flow';

if (process.argv.length > 2) {
  if (process.argv.length !== 3 || process.argv[2] !== '--help') throw new Error('Use test:auth:realm with no arguments');
  console.log('Fresh isolated Keycloak provisioning, signed scoped tokens, hosted PKCE login, denied grant types, drift repair and restart persistence.'); process.exit(0);
}
const secret = () => crypto.randomUUID(); const adminPassword = secret();
const credentials = { providerA: secret(), providerB: secret(), monitor: secret(), viewer: secret(), manager: secret(), redirectUri: 'http://127.0.0.1:8400/callback' };
const docker = new IsolatedDockerProject('acceptance', new URL('../tests/auth/compose.yaml', import.meta.url), {
  KEYCLOAK_PUBLIC_URL: 'http://localhost:8080', KEYCLOAK_DB_PASSWORD: secret(), KEYCLOAK_ADMIN_USERNAME: 'auth03-admin', KEYCLOAK_ADMIN_PASSWORD: adminPassword,
});
const directory = new URL('../.auth-infra/', import.meta.url); await mkdir(directory, { recursive: true });
const checks: string[] = []; const tokens: unknown[] = [];
const report: Record<string, unknown> = { project: docker.name, startedAt: new Date().toISOString(), checks, tokenSummaries: tokens };
let created = false; let base = '';
const service = (client: string, clientSecret: string) => exchangeToken(base, { grant_type: 'client_credentials', client_id: client, client_secret: clientSecret });
async function rejected(parameters: Record<string, string>) {
  const response = await fetch(`${base}/realms/wagering/protocol/openid-connect/token`, { method: 'POST', body: new URLSearchParams(parameters), signal: AbortSignal.timeout(10000) });
  assert.ok([400, 401].includes(response.status), 'Forbidden token request was accepted');
}
try {
  created = true; console.log(`Starting isolated AUTH-03 project ${docker.name}`);
  await docker.compose(['up', '-d', '--wait', '--wait-timeout', '240', 'keycloak'], 300000);
  base = await docker.endpoint((await docker.ids('keycloak'))[0]!, 8080);
  let admin = new KeycloakAdmin(base, 'auth03-admin', adminPassword);
  await admin.request('', 'POST', { realm: 'wagering', enabled: true });
  await assert.rejects(provisionKeycloak(admin, credentials), /unmanaged wagering realm/);
  await admin.request('wagering', 'DELETE');
  checks.push('unmanaged existing realm is refused before provisioning');
  await provisionKeycloak(admin, credentials); checks.push('fresh realm, five clients, permission/composite roles and local accounts provisioned');
  const client = async (name: string) => (await admin.request<{ id: string; standardFlowEnabled: boolean; directAccessGrantsEnabled: boolean; implicitFlowEnabled: boolean; attributes: Record<string, string>; serviceAccountsEnabled: boolean }[]>(`wagering/clients?clientId=${name}`))[0]!;
  const ids = await Promise.all(['wagering-api', 'provider-a', 'provider-b', 'wagering-monitor', 'wagering-operator'].map(async name => (await client(name)).id));
  const discovery = await (await fetch(`${base}/realms/wagering/.well-known/openid-configuration`)).json() as { issuer: string };
  assert.equal(discovery.issuer, 'http://localhost:8080/realms/wagering'); checks.push('wagering discovery advertises canonical issuer');
  const providerRoles = ['provider', 'transactions:submit', 'transactions:read', 'wallets:read'];
  for (const [name, value] of [['provider-a', credentials.providerA], ['provider-b', credentials.providerB]] as const) {
    tokens.push(await signedClaims(base, (await service(name, value)).access_token, name, 'provider', providerRoles, name));
  }
  tokens.push(await signedClaims(base, (await service('wagering-monitor', credentials.monitor)).access_token, 'wagering-monitor', 'monitor', ['monitor', 'metrics:read']));
  checks.push('provider A/B and monitor tokens have valid signatures, audience, expiry and exact isolated roles/identity');
  const injected = await exchangeToken(base, { grant_type: 'client_credentials', client_id: 'provider-a', client_secret: credentials.providerA, provider_id: 'provider-b', caller_type: 'operator' });
  await signedClaims(base, injected.access_token, 'provider-a', 'provider', providerRoles, 'provider-a'); checks.push('token request parameters cannot impersonate another provider or caller type');
  for (const [username, password, roles] of [
    ['operator-viewer', credentials.viewer, ['operator-viewer', 'transactions:read', 'wallets:read', 'wallets:ledger:read']],
    ['operator-manager', credentials.manager, ['operator-manager', 'operator-viewer', 'transactions:read', 'wallets:read', 'wallets:ledger:read', 'wallets:create', 'wallets:reconcile']],
  ] as const) {
    const login = await operatorLogin(base, credentials.redirectUri, username, password);
    await assert.rejects(login.flow.complete(login.callback.searchParams.get('code')!, 'invalid-state'));
    const result = await login.complete(); tokens.push(await signedClaims(base, result.access_token, 'wagering-operator', 'operator', [...roles]));
    assert.ok(result.id_token); const idClaims = JSON.parse(Buffer.from(result.id_token.split('.')[1]!, 'base64url').toString());
    assert.equal(idClaims.aud, 'wagering-operator'); assert.equal(idClaims.caller_type, undefined); assert.equal(idClaims.provider_id, undefined);
    await assert.rejects(login.complete());
  }
  checks.push('viewer and manager obtain exact roles through real hosted Authorization Code/S256 login; state/reuse and ID-token audience checked');
  await rejected({ grant_type: 'password', client_id: 'wagering-operator', username: 'operator-manager', password: credentials.manager });
  const invalidProof = await operatorLogin(base, credentials.redirectUri, 'operator-manager', credentials.manager);
  await rejected({ grant_type: 'authorization_code', client_id: 'wagering-operator', code: invalidProof.callback.searchParams.get('code')!,
    redirect_uri: credentials.redirectUri, code_verifier: 'incorrect-verifier'.repeat(4) });
  await rejected({ grant_type: 'client_credentials', client_id: 'wagering-operator' });
  await rejected({ grant_type: 'client_credentials', client_id: 'provider-b', client_secret: credentials.providerA });
  await rejected({ grant_type: 'client_credentials', client_id: 'provider-a', client_secret: credentials.providerA, scope: 'wallets:create' });
  const operator = await client('wagering-operator'); assert.equal(operator.attributes['pkce.code.challenge.method'], 'S256');
  for (const name of ['provider-a', 'provider-b', 'wagering-monitor', 'wagering-operator']) {
    const c = await client(name); assert.equal(c.directAccessGrantsEnabled, false); assert.equal(c.implicitFlowEnabled, false);
    assert.equal(c.standardFlowEnabled, name === 'wagering-operator'); assert.equal(c.serviceAccountsEnabled, name !== 'wagering-operator');
  }
  const noPkce = await fetch(`${base}/realms/wagering/protocol/openid-connect/auth?${new URLSearchParams({ client_id: 'wagering-operator', response_type: 'code', scope: 'openid', redirect_uri: credentials.redirectUri })}`, { redirect: 'manual' });
  assert.ok(noPkce.status >= 400 || (noPkce.status === 302 && new URL(noPkce.headers.get('Location')!).searchParams.has('error')));
  checks.push('wrong secrets, privilege scopes, missing PKCE, operator client credentials and password grants rejected; implicit flow disabled');
  const api = await client('wagering-api'); const provider = await client('provider-a');
  const providerUser = await admin.request<{ id: string }>(`wagering/clients/${provider.id}/service-account-user`);
  const createRole = await admin.request(`wagering/clients/${api.id}/roles/wallets%3Acreate`);
  await admin.request(`wagering/users/${providerUser.id}/role-mappings/clients/${api.id}`, 'POST', [createRole]);
  const providerMapper = (await admin.request<{ id: string; name: string; config: Record<string, string> }[]>(`wagering/clients/${provider.id}/protocol-mappers/models`)).find(mapper => mapper.name === 'provider_id')!;
  await admin.request(`wagering/clients/${provider.id}/protocol-mappers/models/${providerMapper.id}`, 'PUT', { ...providerMapper, config: { ...providerMapper.config, 'claim.value': 'provider-b' } });
  const manager = (await admin.request<{ id: string }[]>('wagering/users?username=operator-manager&exact=true'))[0]!;
  const changedPassword = secret(); await admin.request(`wagering/users/${manager.id}/reset-password`, 'PUT', { type: 'password', value: changedPassword, temporary: false });
  await provisionKeycloak(admin, credentials);
  assert.deepEqual(await Promise.all(['wagering-api', 'provider-a', 'provider-b', 'wagering-monitor', 'wagering-operator'].map(async name => (await client(name)).id)), ids);
  const bound = await admin.request<{ name: string }[]>(`wagering/users/${providerUser.id}/role-mappings/clients/${api.id}`);
  assert.deepEqual(bound.map(role => role.name), ['provider']);
  await (await operatorLogin(base, credentials.redirectUri, 'operator-manager', changedPassword)).complete();
  await signedClaims(base, (await service('provider-a', credentials.providerA)).access_token, 'provider-a', 'provider', providerRoles, 'provider-a');
  checks.push('provisioning rerun preserves client IDs/passwords while repairing identity-claim drift and unauthorized managed-role assignments');
  const rotated = { ...credentials, providerA: secret() };
  await provisionKeycloak(admin, rotated);
  await signedClaims(base, (await service('provider-a', rotated.providerA)).access_token, 'provider-a', 'provider', providerRoles, 'provider-a');
  await rejected({ grant_type: 'client_credentials', client_id: 'provider-a', client_secret: credentials.providerA });
  checks.push('configured service secret updates invalidate the old client secret');
  await provisionKeycloak(admin, credentials, true);
  await (await operatorLogin(base, credentials.redirectUri, 'operator-manager', credentials.manager)).complete(); checks.push('explicit local password reset restores configured development password');
  const beforeRestart = await service('provider-b', credentials.providerB);
  await docker.compose(['up', '-d', '--force-recreate', '--wait', '--wait-timeout', '240', 'keycloak'], 300000);
  base = await docker.endpoint((await docker.ids('keycloak'))[0]!, 8080); admin = new KeycloakAdmin(base, 'auth03-admin', adminPassword);
  await signedClaims(base, (await service('provider-b', credentials.providerB)).access_token, 'provider-b', 'provider', providerRoles, 'provider-b');
  await signedClaims(base, beforeRestart.access_token, 'provider-b', 'provider', providerRoles, 'provider-b');
  await (await operatorLogin(base, credentials.redirectUri, 'operator-viewer', credentials.viewer)).complete();
  checks.push('configured service/operator identities and signing-key-backed tokens survive Keycloak container recreation');
  report.status = 'passed'; console.log(`AUTH-03 passed: ${checks.length} checks`);
} catch (error) { report.status = 'failed'; report.error = error instanceof Error ? error.message : 'Realm verification failed'; console.error('AUTH-03 failed; inspect the sanitized report.'); process.exitCode = 1; }
finally {
  try { if (created) await Bun.write(new URL(`${docker.name}-realm.log`, directory), await docker.compose(['logs', '--no-color'])); }
  finally { try { if (created) { await docker.cleanup(); report.cleanedUp = true; } }
    finally { report.finishedAt = new Date().toISOString(); await Bun.write(new URL(`${docker.name}-realm.json`, directory), JSON.stringify(report, null, 2) + '\n'); } }
}
