import assert from 'node:assert/strict';
import { decodeJwt } from 'jose';
import { KeycloakAdmin } from '../../scripts/lib/keycloak-admin';
import { exchangeToken } from '../../scripts/lib/keycloak-token';

/** Mutates only the disposable realm owned by test:auth:http. No private keys are exported. */
export async function shortLivedProviderToken(admin: KeycloakAdmin, base: string, secret: string) {
  const client = (await admin.request<{ id: string; attributes: Record<string, string> }[]>('wagering/clients?clientId=provider-a'))[0]!;
  const path = `wagering/clients/${client.id}`;
  const realm = await admin.request<{ accessTokenLifespan: number }>('wagering');
  const lifetime = client.attributes?.['access.token.lifespan'] ?? String(realm.accessTokenLifespan);
  try {
    await admin.request(path, 'PUT', { attributes: { ...client.attributes, 'access.token.lifespan': '1' } });
    const result = await exchangeToken(base, { grant_type: 'client_credentials', client_id: 'provider-a', client_secret: secret });
    const claims = decodeJwt(result.access_token);
    assert.ok(claims.exp && claims.iat && claims.exp - claims.iat <= 2, 'Expected actual short-lived Keycloak token');
    return { token: result.access_token, expiresAt: claims.exp };
  } finally {
    // Client PUT merges attributes: explicitly restore the effective lifespan rather than omitting the override.
    await admin.request(path, 'PUT', { attributes: { ...client.attributes, 'access.token.lifespan': lifetime } });
  }
}

export async function rotateSigningKey(admin: KeycloakAdmin) {
  type Keys = { active: Record<string, string>; keys: { kid: string; providerId: string }[] };
  const realm = await admin.request<{ id: string }>('wagering');
  const previous = await admin.request<Keys>('wagering/keys');
  const oldKid = previous.active.RS256; assert.ok(oldKid);
  const oldProvider = previous.keys.find(key => key.kid === oldKid)?.providerId; assert.ok(oldProvider);
  await admin.request('wagering/components', 'POST', { name: 'auth07-rotation', providerId: 'rsa-generated',
    providerType: 'org.keycloak.keys.KeyProvider', parentId: realm.id,
    config: { priority: ['100000'], active: ['true'], enabled: ['true'], algorithm: ['RS256'], keySize: ['2048'] } });
  const current = await admin.request<Keys>('wagering/keys');
  const newKid = current.active.RS256; assert.ok(newKid); assert.notEqual(newKid, oldKid);
  assert.ok(current.keys.some(key => key.kid === oldKid), 'Rotation must retain overlap');
  return { oldKid, newKid, retireOld: () => admin.request(`wagering/components/${oldProvider}`, 'DELETE') };
}

export async function unprivilegedProviderToken(admin: KeycloakAdmin, base: string, secret: string) {
  const clients = await admin.request<{ id: string; clientId: string }[]>('wagering/clients');
  const provider = clients.find(client => client.clientId === 'provider-a')!;
  const api = clients.find(client => client.clientId === 'wagering-api')!;
  const user = await admin.request<{ id: string }>(`wagering/clients/${provider.id}/service-account-user`);
  const path = `wagering/users/${user.id}/role-mappings/clients/${api.id}`;
  const roles = await admin.request<{ id: string; name: string }[]>(path);
  assert.ok(roles.length);
  try {
    await admin.request(path, 'DELETE', roles);
    return (await exchangeToken(base, { grant_type: 'client_credentials', client_id: 'provider-a', client_secret: secret })).access_token;
  } finally { await admin.request(path, 'POST', roles); }
}
