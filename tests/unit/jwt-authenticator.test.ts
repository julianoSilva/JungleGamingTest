import { afterAll, expect, test } from 'bun:test';
import { generateKeyPair, exportJWK, SignJWT, type JWTPayload } from 'jose';
import { fixtureIssuer, fixtureKey, fixtureJwks } from '../auth/signed-fixture';
import { JwtAuthenticator } from '../../src/modules/auth/infrastructure/jwt-authenticator';
import { loadAuthEnvironment } from '../../src/modules/auth/auth-environment';

let available = true; let malformed = false; let requests = 0; let keys = fixtureJwks.keys as Record<string, unknown>[];
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() { requests++; return !available ? new Response('unavailable', { status: 503 }) : malformed ? new Response('invalid json') : Response.json({ keys }); } });
afterAll(() => server.stop(true));
const environment = loadAuthEnvironment({ AUTH_ISSUER: fixtureIssuer, AUTH_JWKS_URI: `${server.url.origin}/jwks` });
const verifier = () => new JwtAuthenticator(environment);
export async function mint(overrides: JWTPayload = {}, header: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ iss: fixtureIssuer, aud: 'wagering-api', sub: 'subject', azp: 'provider-a', typ: 'Bearer', caller_type: 'provider', provider_id: 'provider-a',
    iat: now, exp: now + 300, resource_access: { 'wagering-api': { roles: ['provider', 'wallets:read'] } }, ...overrides })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT', kid: 'financial-fixture', ...header }).sign(fixtureKey);
}
test('valid JWT produces a detached frozen principal without retaining raw token claims', async () => {
  const principal = await verifier().authenticate(await mint());
  expect(principal).toMatchObject({ issuer: fixtureIssuer, subject: 'subject', clientId: 'provider-a', callerType: 'provider', providerId: 'provider-a', permissions: ['wallets:read'] });
  expect(Object.isFrozen(principal)).toBe(true); expect(Object.isFrozen(principal.permissions)).toBe(true);
  expect(Object.keys(principal).sort()).toEqual(['callerType', 'clientId', 'expiresAt', 'issuer', 'permissions', 'providerId', 'subject']);
});
test.each([
  { iss: 'http://other/realms/wagering' }, { aud: 'other-api' }, { exp: Math.floor(Date.now() / 1000) - 60 }, { exp: undefined },
  { nbf: Math.floor(Date.now() / 1000) + 60 }, { iat: Math.floor(Date.now() / 1000) + 60 }, { sub: '' }, { sub: undefined },
  { azp: 'unknown' }, { azp: 'wagering-api' }, { typ: 'ID' }, { caller_type: 'operator' }, { provider_id: 'provider-b' },
  { resource_access: { 'wagering-api': { roles: ['wallets:create'] } } }, { resource_access: { 'wagering-api': { roles: 'wallets:read' } } },
  { azp: 'wagering-monitor', caller_type: 'monitor', provider_id: 'provider-a' },
] as JWTPayload[])('rejects invalid token claims %j', async payload => {
  await expect(verifier().authenticate(await mint(payload))).rejects.toMatchObject({ code: 'AUTHENTICATION_REQUIRED' });
});
test('rejects tampered signatures, unknown keys, wrong algorithms, malformed/oversized credentials', async () => {
  const token = await mint(); const parts = token.split('.');
  parts[2] = `${parts[2]![0] === 'a' ? 'b' : 'a'}${parts[2]!.slice(1)}`;
  const hs = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).sign(new TextEncoder().encode('a'.repeat(32)));
  for (const invalid of [parts.join('.'), await mint({}, { kid: 'unknown' }), hs, 'broken', 'x'.repeat(16385)]) {
    await expect(verifier().authenticate(invalid)).rejects.toMatchObject({ code: 'AUTHENTICATION_REQUIRED' });
  }
});
test('header key URLs do not override the configured JWKS source', async () => {
  const principal = await verifier().authenticate(await mint({}, { jku: 'http://untrusted.invalid/jwks' }));
  expect(principal.providerId).toBe('provider-a');
});
test('warm cache verifies known keys during outage, rejects expired tokens, and cold cache fails closed', async () => {
  const warm = verifier(); const token = await mint(); await warm.authenticate(token); const before = requests;
  available = false;
  try {
    await expect(warm.authenticate(token)).resolves.toHaveProperty('providerId', 'provider-a'); expect(requests).toBe(before);
    await expect(warm.authenticate(await mint({ exp: Math.floor(Date.now() / 1000) - 60 }))).rejects.toMatchObject({ code: 'AUTHENTICATION_REQUIRED' });
    await expect(verifier().authenticate(token)).rejects.toMatchObject({ code: 'AUTHENTICATION_UNAVAILABLE' });
  } finally { available = true; }
});
test('expired key cache is never used as an outage fallback', async () => {
  const auth = new JwtAuthenticator(environment, { cacheMaxAge: 20 }); const token = await mint(); await auth.authenticate(token);
  await Bun.sleep(30); available = false;
  try { await expect(auth.authenticate(token)).rejects.toMatchObject({ code: 'AUTHENTICATION_UNAVAILABLE' }); }
  finally { available = true; }
});
test('malformed key-service responses fail as unavailable without exposing diagnostics', async () => {
  malformed = true;
  try { await expect(verifier().authenticate(await mint())).rejects.toMatchObject({ code: 'AUTHENTICATION_UNAVAILABLE', message: 'Authentication is temporarily unavailable' }); }
  finally { malformed = false; }
});
test('key rotation refreshes unknown kids after cooldown and keeps overlapping old keys valid', async () => {
  const auth = new JwtAuthenticator(environment, { cooldownDuration: 20 }); const old = await mint(); await auth.authenticate(old);
  const pair = await generateKeyPair('RS256', { extractable: true }); const jwk = await exportJWK(pair.publicKey);
  keys = [...fixtureJwks.keys, { ...jwk, kid: 'rotated', alg: 'RS256', use: 'sig' }];
  try {
    const now = Math.floor(Date.now() / 1000);
    const payload = { iss: fixtureIssuer, aud: 'wagering-api', sub: 'subject', iat: now, exp: now + 300, azp: 'provider-a', typ: 'Bearer', caller_type: 'provider', provider_id: 'provider-a' };
    const token = await new SignJWT(payload).setProtectedHeader({ alg: 'RS256', typ: 'JWT', kid: 'rotated' }).sign(pair.privateKey);
    await Bun.sleep(25); await expect(auth.authenticate(token)).resolves.toHaveProperty('providerId', 'provider-a');
    await expect(auth.authenticate(old)).resolves.toHaveProperty('providerId', 'provider-a');
  } finally { keys = fixtureJwks.keys as Record<string, unknown>[]; }
});
test.each([{ AUTH_ISSUER: 'file:///secret' }, { AUTH_JWKS_URI: 'http://user:secret@localhost/jwks' }, { AUTH_JWKS_URI: 'http://untrusted.invalid/jwks' }, { AUTH_PROVIDER_CLIENTS: '[]' },
  { AUTH_PROVIDER_CLIENTS: '{"wagering-operator":"provider-a"}' }, { AUTH_PROVIDER_CLIENTS: '{"provider-a":"__internal__"}' }])('rejects unsafe authentication configuration %j', env => {
  expect(() => loadAuthEnvironment(env)).toThrow();
});
