import { importPKCS8, exportJWK, SignJWT } from 'jose';
// Public test credential, trusted ONLY by explicitly configured disposable test servers.
export const fixtureIssuer = 'http://test-jwks:8081/realms/wagering';
export const fixtureKey = await importPKCS8(await Bun.file(new URL('./signing-key.pem', import.meta.url)).text(), 'RS256', { extractable: true });
const exported = await exportJWK(fixtureKey);
export const fixtureJwks = { keys: [{ kty: exported.kty, n: exported.n, e: exported.e, kid: 'financial-fixture', alg: 'RS256', use: 'sig' }] };
let cached = ''; let renewAt = 0;
export async function fixtureAuthorization() {
  if (Date.now() >= renewAt) {
    cached = await new SignJWT({ typ: 'Bearer', azp: 'wagering-operator', caller_type: 'operator',
      resource_access: { 'wagering-api': { roles: ['operator-manager', 'transactions:read', 'wallets:read', 'wallets:ledger:read', 'wallets:create', 'wallets:reconcile'] } } })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT', kid: 'financial-fixture' }).setIssuer(fixtureIssuer).setAudience('wagering-api')
      .setSubject('financial-fixture-operator').setIssuedAt().setExpirationTime('5m').sign(fixtureKey);
    renewAt = Date.now() + 120000;
  }
  return `Bearer ${cached}`;
}
export async function fixtureFetch(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  new Headers(init?.headers).forEach((value, key) => headers.set(key, value));
  if (/^\/(wallets|wagering|providers)(\/|$)|^\/metrics$/.test(url.pathname) && !headers.has('Authorization')) headers.set('Authorization', await fixtureAuthorization());
  return globalThis.fetch(input, { ...init, headers });
}
