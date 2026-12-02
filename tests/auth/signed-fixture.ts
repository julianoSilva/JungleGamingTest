import { importPKCS8, exportJWK, SignJWT } from 'jose';
import { fixtureProviderClients } from './provider-fixture';
// Public test credential, trusted ONLY by explicitly configured disposable test servers.
export const fixtureIssuer = 'http://test-jwks:8081/realms/wagering';
export const fixtureKey = await importPKCS8(await Bun.file(new URL('./signing-key.pem', import.meta.url)).text(), 'RS256', { extractable: true });
const exported = await exportJWK(fixtureKey);
export const fixtureJwks = { keys: [{ kty: exported.kty, n: exported.n, e: exported.e, kid: 'financial-fixture', alg: 'RS256', use: 'sig' }] };
const cached = new Map<string, { token: string; renewAt: number }>();
export async function fixtureAuthorization(caller: 'operator' | 'viewer' | 'monitor' | { providerId: string } = 'operator') {
  const provider = typeof caller === 'object' ? caller.providerId : undefined;
  if (provider && !Object.hasOwn(fixtureProviderClients, provider)) throw new Error('Unknown fixture provider');
  const key = provider ?? String(caller); const existing = cached.get(key);
  if (existing && Date.now() < existing.renewAt) return existing.token;
  const type = provider ? 'provider' : caller === 'monitor' ? 'monitor' : 'operator';
  const client = provider ?? (type === 'monitor' ? 'wagering-monitor' : 'wagering-operator');
  const roles = provider ? ['provider', 'transactions:submit', 'transactions:read', 'wallets:read'] : type === 'monitor' ? ['monitor', 'metrics:read'] :
    ['transactions:read', 'wallets:read', 'wallets:ledger:read', ...(caller === 'viewer' ? ['operator-viewer'] : ['operator-manager', 'wallets:create', 'wallets:reconcile'])];
  const token = `Bearer ${await new SignJWT({ typ: 'Bearer', azp: client, caller_type: type, ...(provider ? { provider_id: provider } : {}),
      resource_access: { 'wagering-api': { roles } } })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT', kid: 'financial-fixture' }).setIssuer(fixtureIssuer).setAudience('wagering-api')
      .setSubject(`financial-fixture-${key}`).setIssuedAt().setExpirationTime('5m').sign(fixtureKey)}`;
  cached.set(key, { token, renewAt: Date.now() + 120000 }); return token;
}
export async function fixtureFetch(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  new Headers(init?.headers).forEach((value, key) => headers.set(key, value));
  if (/^\/(wallets|wagering|providers)(\/|$)|^\/metrics$/.test(url.pathname) && !headers.has('Authorization')) {
    let caller: Parameters<typeof fixtureAuthorization>[0] = url.pathname === '/metrics' ? 'monitor' : 'operator';
    if (url.pathname === '/wagering/transactions' && (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase() === 'POST') {
      let provider = 'provider-a';
      try { const text = typeof init?.body === 'string' ? init.body : input instanceof Request ? await input.clone().text() : ''; const id = JSON.parse(text).providerId;
        if (typeof id === 'string' && Object.hasOwn(fixtureProviderClients, id)) provider = id; } catch { /* Let HTTP/business validation reject malformed input. */ }
      caller = { providerId: provider };
    }
    headers.set('Authorization', await fixtureAuthorization(caller));
  }
  return globalThis.fetch(input, { ...init, headers });
}
