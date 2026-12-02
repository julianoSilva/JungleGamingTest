import assert from 'node:assert/strict';
import { mkdir, readdir } from 'node:fs/promises';
import { Client } from 'pg';
import { IsolatedDockerProject } from './lib/isolated-docker-project';

if (process.argv.length > 2) {
  if (process.argv.length !== 3 || process.argv[2] !== '--help') throw new Error('Use test:auth:infra with no arguments');
  console.log('Creates an isolated PostgreSQL/Keycloak stack; checks setup reruns, issuer consistency, storage isolation and persistence; removes only its generated resources.');
  process.exit(0);
}
const password = crypto.randomUUID(); const canonical = 'http://localhost:8080';
const docker = new IsolatedDockerProject('acceptance', new URL('../tests/auth/compose.yaml', import.meta.url), {
  KEYCLOAK_PUBLIC_URL: canonical, KEYCLOAK_DB_PASSWORD: password, KEYCLOAK_ADMIN_USERNAME: 'auth02-admin', KEYCLOAK_ADMIN_PASSWORD: password,
});
const directory = new URL('../.auth-infra/', import.meta.url); await mkdir(directory, { recursive: true });
const report: Record<string, unknown> = { project: docker.name, startedAt: new Date().toISOString(), checks: [] };
const checks = report.checks as string[]; let created = false; let db: Client | undefined; let base = '';
const realm = `auth02-probe-${crypto.randomUUID()}`; let token = '';
async function login() {
  const response = await fetch(`${base}/realms/master/protocol/openid-connect/token`, { method: 'POST',
    body: new URLSearchParams({ grant_type: 'password', client_id: 'admin-cli', username: 'auth02-admin', password }), signal: AbortSignal.timeout(10000) });
  assert.equal(response.status, 200, 'Bootstrap admin login failed');
  token = (await response.json() as { access_token: string }).access_token; assert.ok(token);
}
async function admin(path: string, method = 'GET', body?: unknown) {
  return fetch(`${base}/admin/${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10000) });
}
async function discovery() {
  const response = await fetch(`${base}/realms/master/.well-known/openid-configuration`, { signal: AbortSignal.timeout(10000) });
  assert.equal(response.status, 200); const data = await response.json() as { issuer: string };
  assert.equal(data.issuer, `${canonical}/realms/master`); return data.issuer;
}
try {
  await docker.compose(['config', '--quiet']); created = true;
  console.log(`Starting isolated AUTH-02 project ${docker.name}`);
  await docker.compose(['up', '-d', '--wait', '--wait-timeout', '240', 'keycloak'], 300000);
  base = await docker.endpoint((await docker.ids('keycloak'))[0]!, 8080);
  report.issuer = await discovery(); checks.push('fresh PostgreSQL volume bootstraps ready Keycloak');
  const pg = await docker.endpoint((await docker.ids('postgres'))[0]!, 5432);
  db = new Client({ connectionString: `postgresql://wagering:wagering@127.0.0.1:${new URL(pg).port}/postgres` }); await db.connect();
  const role = (await db.query("SELECT rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls FROM pg_roles WHERE rolname='keycloak'")).rows[0];
  assert.deepEqual(role, { rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolbypassrls: false });
  assert.equal((await db.query("SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname='keycloak'")).rows[0].owner, 'keycloak');
  assert.equal((await db.query("SELECT count(*) AS n FROM pg_database WHERE datname IN ('wagering','keycloak')")).rows[0].n, '2');
  checks.push('separate database owned by restricted Keycloak login');
  const application = new Client({ host: '127.0.0.1', port: Number(new URL(pg).port), database: 'wagering', user: 'wagering', password: 'wagering' });
  await application.connect();
  try {
    for (const name of (await readdir(new URL('../migrations/', import.meta.url))).filter(name => name.endsWith('.up.sql')).sort()) {
      await application.query(await Bun.file(new URL(`../migrations/${name}`, import.meta.url)).text());
    }
  } finally { await application.end(); }
  const restricted = new Client({ host: '127.0.0.1', port: Number(new URL(pg).port), database: 'wagering', user: 'keycloak', password });
  await restricted.connect();
  try {
    assert.equal((await restricted.query("SELECT has_schema_privilege(current_user,'public','CREATE') AS allowed")).rows[0].allowed, false);
    await assert.rejects(restricted.query('SELECT * FROM wagering.wallets'), { code: '42501' });
    await assert.rejects(restricted.query('CREATE TABLE public.auth02_probe(id integer)'), { code: '42501' });
  } finally { await restricted.end(); }
  checks.push('Keycloak login cannot read financial tables or create application database objects');
  await login();
  const info = await admin('serverinfo'); assert.equal(info.status, 200);
  report.keycloakVersion = (await info.json() as { systemInfo: { version: string } }).systemInfo.version;
  assert.equal((await admin('realms', 'POST', { realm, enabled: true, displayName: realm })).status, 201);
  checks.push('bootstrap administrator can persist disposable realm configuration');
  report.containerProbe = JSON.parse(await docker.compose(['run', '--rm', '--no-deps', 'probe', 'bun', '/tests/issuer-probe.ts', canonical]));
  checks.push('host and container discovery return identical issuer; internal JWKS reachable');
  await docker.compose(['run', '--rm', '--no-deps', 'keycloak-db-setup']);
  checks.push('database setup reruns against existing populated database');
  await docker.compose(['restart', 'keycloak']);
  await docker.compose(['up', '-d', '--wait', '--wait-timeout', '180', 'keycloak'], 240000);
  base = await docker.endpoint((await docker.ids('keycloak'))[0]!, 8080); await discovery(); await login();
  assert.equal((await admin(`realms/${realm}`)).status, 200); checks.push('configuration survives Keycloak restart');
  await db.end(); db = undefined;
  await docker.compose(['down']);
  await docker.compose(['up', '-d', '--wait', '--wait-timeout', '240', 'keycloak'], 300000);
  base = await docker.endpoint((await docker.ids('keycloak'))[0]!, 8080); await discovery(); await login();
  const persisted = await admin(`realms/${realm}`); assert.equal(persisted.status, 200);
  assert.equal((await persisted.json() as { displayName: string }).displayName, realm);
  checks.push('realm and admin survive recreation of all containers with retained PostgreSQL volume');
  assert.equal((await admin(`realms/${realm}`, 'DELETE')).status, 204);
  report.status = 'passed'; console.log(`AUTH-02 passed: ${checks.length} checks`);
} catch (error) {
  report.status = 'failed'; report.error = error instanceof Error ? error.message : 'Infrastructure verification failed';
  process.exitCode = 1; console.error('AUTH-02 failed; inspect the sanitized report and local stack log.');
} finally {
  await db?.end();
  try { if (created) await Bun.write(new URL(`${docker.name}.log`, directory), await docker.compose(['logs', '--no-color'])); }
  finally {
    try { if (created) { await docker.cleanup(); report.cleanedUp = true; } }
    finally { report.finishedAt = new Date().toISOString(); await Bun.write(new URL(`${docker.name}.json`, directory), JSON.stringify(report, null, 2) + '\n'); }
  }
}
