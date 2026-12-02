import assert from 'node:assert/strict';
import { createPublicKey, verify, type JsonWebKeyInput } from 'node:crypto';
import { operatorAuthorization } from '../../scripts/lib/keycloak-token';

export async function signedClaims(base: string, token: string, client: string, caller: string, expectedRoles: string[], provider?: string) {
  const pieces = token.split('.'); assert.equal(pieces.length, 3);
  const header = JSON.parse(Buffer.from(pieces[0]!, 'base64url').toString()) as { alg: string; kid: string };
  assert.equal(header.alg, 'RS256');
  const response = await fetch(`${base}/realms/wagering/protocol/openid-connect/certs`, { signal: AbortSignal.timeout(10000) });
  assert.equal(response.status, 200);
  const jwk = (await response.json() as { keys: (JsonWebKeyInput['key'] & { kid: string })[] }).keys.find(key => key.kid === header.kid); assert.ok(jwk);
  assert.ok(verify('RSA-SHA256', Buffer.from(`${pieces[0]}.${pieces[1]}`), createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(pieces[2]!, 'base64url')));
  const claims = JSON.parse(Buffer.from(pieces[1]!, 'base64url').toString());
  assert.ok(typeof claims.sub === 'string' && claims.sub.length > 0);
  assert.equal(claims.iss, 'http://localhost:8080/realms/wagering'); assert.equal(claims.azp, client);
  assert.ok((Array.isArray(claims.aud) ? claims.aud : [claims.aud]).includes('wagering-api'));
  assert.equal(claims.caller_type, caller); assert.equal(claims.provider_id, provider);
  assert.ok(claims.exp > Date.now() / 1000 && claims.exp - claims.iat <= 300);
  assert.deepEqual([...claims.resource_access['wagering-api'].roles].sort(), [...expectedRoles].sort());
  return { client, callerType: caller, ...(provider ? { providerId: provider } : {}), audience: 'wagering-api', permissions: expectedRoles.filter(role => role.includes(':')).sort(), signatureVerified: true };
}

/** Exercise the real hosted login form and S256 code exchange without enabling password grant. */
export async function operatorLogin(base: string, redirectUri: string, username: string, password: string) {
  const flow = operatorAuthorization(base, redirectUri); const cookies = new Map<string, string>();
  async function request(url: string, options: RequestInit = {}) {
    const transport = new URL(url); const endpoint = new URL(base);
    assert.ok([endpoint.origin, 'http://localhost:8080'].includes(transport.origin), 'Unexpected browser-flow origin');
    transport.host = endpoint.host; // Isolated random host port; canonical issuer remains unchanged.
    const response = await fetch(transport, { ...options, redirect: 'manual', headers: { Cookie: [...cookies].map(([key, value]) => `${key}=${value}`).join('; '), ...options.headers }, signal: AbortSignal.timeout(10000) });
    for (const value of response.headers.getSetCookie()) {
      const pair = value.split(';')[0]!; const i = pair.indexOf('='); cookies.set(pair.slice(0, i), pair.slice(i + 1));
    }
    return response;
  }
  const page = await request(flow.url.toString()); assert.equal(page.status, 200);
  const html = await page.text(); const action = /<form\b[^>]*\bid="kc-form-login"[^>]*\baction="([^"]+)"/i.exec(html)?.[1];
  assert.ok(action, 'Expected Keycloak hosted login form');
  const posted = await request(action.replaceAll('&amp;', '&'), { method: 'POST', body: new URLSearchParams({ username, password, credentialId: '' }) });
  assert.equal(posted.status, 302, 'Hosted operator login did not finish');
  const callback = new URL(posted.headers.get('Location')!);
  assert.equal(`${callback.origin}${callback.pathname}`, redirectUri); assert.ok(!callback.searchParams.has('error'));
  assert.ok(callback.searchParams.get('code'));
  return { flow, callback, complete: () => flow.complete(callback.searchParams.get('code')!, callback.searchParams.get('state')!) };
}
