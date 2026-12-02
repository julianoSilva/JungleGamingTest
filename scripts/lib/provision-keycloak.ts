import { apiClient, applicationRoles, clients, managedBy, permissions, realmName, validateCredentials, type RealmCredentials } from '../../infra/keycloak/realm';
import { KeycloakAdmin } from './keycloak-admin';

interface Role { id: string; name: string }
interface Client { id: string; clientId: string; attributes?: Record<string, string> }
interface User { id: string; username: string }
/** Reconcile only managed realm settings, named clients/roles and development account bindings. */
export async function provisionKeycloak(admin: KeycloakAdmin, credentials: RealmCredentials, resetPasswords = false) {
  validateCredentials(credentials);
  const root = encodeURIComponent(realmName);
  const current = await admin.request<{ attributes?: Record<string, string> } | undefined>(root, 'GET', undefined, true);
  if (current && current.attributes?.['wagering.managed-by'] !== managedBy) throw new Error('Refusing to adopt an unmanaged wagering realm');
  const realm = { realm: realmName, enabled: true, displayName: 'Local wagering', registrationAllowed: false,
    resetPasswordAllowed: false, editUsernameAllowed: false, loginWithEmailAllowed: false, rememberMe: false, sslRequired: 'none',
    accessTokenLifespan: 300, ssoSessionIdleTimeout: 1800, ssoSessionMaxLifespan: 36000, bruteForceProtected: true,
    defaultSignatureAlgorithm: 'RS256', attributes: { ...current?.attributes, 'wagering.managed-by': managedBy } };
  await admin.request(current ? root : '', current ? 'PUT' : 'POST', realm);
  const realmScopes = await admin.request<{ id: string; name: string }[]>(`${root}/client-scopes`);
  const configured = clients(credentials); const clientIds = new Map<string, string>();
  for (const desired of configured) {
    const existing = (await admin.request<Client[]>(`${root}/clients?clientId=${encodeURIComponent(desired.clientId)}`)).find(c => c.clientId === desired.clientId);
    if (existing && existing.attributes?.['wagering.managed-by'] !== managedBy) throw new Error('Refusing to adopt an unmanaged application client');
    const { protocolMappers, ...settings } = desired;
    await admin.request(existing ? `${root}/clients/${existing.id}` : `${root}/clients`, existing ? 'PUT' : 'POST', settings);
    const id = existing?.id ?? (await admin.request<Client[]>(`${root}/clients?clientId=${desired.clientId}`))[0]!.id;
    clientIds.set(desired.clientId, id);
    // Client PUT does not reconcile assigned scopes. Update scope membership explicitly.
    for (const [kind, wanted] of [['default-client-scopes', desired.defaultClientScopes], ['optional-client-scopes', desired.optionalClientScopes]] as const) {
      const wantedNames: readonly string[] = wanted;
      const assigned = await admin.request<{ id: string; name: string }[]>(`${root}/clients/${id}/${kind}`);
      for (const scope of assigned.filter(scope => !wantedNames.includes(scope.name))) await admin.request(`${root}/clients/${id}/${kind}/${scope.id}`, 'DELETE');
      for (const name of wanted) {
        const scope = realmScopes.find(scope => scope.name === name);
        if (!scope) throw new Error('Required built-in client scope is missing');
        if (!assigned.some(existing => existing.id === scope.id)) await admin.request(`${root}/clients/${id}/${kind}/${scope.id}`, 'PUT');
      }
    }
    const mappers = await admin.request<{ id: string }[]>(`${root}/clients/${id}/protocol-mappers/models`);
    for (const mapper of mappers) await admin.request(`${root}/clients/${id}/protocol-mappers/models/${mapper.id}`, 'DELETE');
    for (const mapper of protocolMappers) await admin.request(`${root}/clients/${id}/protocol-mappers/models`, 'POST', mapper);
  }
  const api = clientIds.get(apiClient)!; const roles = new Map<string, Role>();
  for (const name of [...permissions, ...Object.keys(applicationRoles)]) {
    const path = `${root}/clients/${api}/roles/${encodeURIComponent(name)}`;
    let role = await admin.request<Role | undefined>(path, 'GET', undefined, true);
    if (!role) { await admin.request(`${root}/clients/${api}/roles`, 'POST', { name }); role = await admin.request<Role>(path); }
    roles.set(name, role);
  }
  for (const [name, role] of roles) {
    const path = `${root}/clients/${api}/roles/${encodeURIComponent(name)}/composites`;
    const existing = await admin.request<Role[]>(path);
    if (existing.length) await admin.request(path, 'DELETE', existing);
    const children = applicationRoles[name] ?? [];
    if (children.length) await admin.request(path, 'POST', children.map(child => roles.get(child)!));
  }
  async function bind(path: string, desired: Role[]) {
    const previous = await admin.request<Role[]>(path);
    if (previous.length) await admin.request(path, 'DELETE', previous);
    if (desired.length) await admin.request(path, 'POST', desired);
  }
  for (const [client, names] of Object.entries({ 'provider-a': ['provider'], 'provider-b': ['provider'], 'wagering-monitor': ['monitor'], 'wagering-operator': ['operator-viewer', 'operator-manager'] })) {
    const id = clientIds.get(client)!;
    await bind(`${root}/clients/${id}/scope-mappings/clients/${api}`, names.map(name => roles.get(name)!));
    if (client !== 'wagering-operator') {
      const user = await admin.request<User>(`${root}/clients/${id}/service-account-user`);
      await bind(`${root}/users/${user.id}/role-mappings/clients/${api}`, names.map(name => roles.get(name)!));
    }
  }
  for (const account of [{ username: 'operator-viewer', role: 'operator-viewer', password: credentials.viewer }, { username: 'operator-manager', role: 'operator-manager', password: credentials.manager }]) {
    const existing = (await admin.request<User[]>(`${root}/users?username=${account.username}&exact=true`))[0];
    const profile = { username: account.username, enabled: true, firstName: 'Local', lastName: account.role, email: `${account.username}@example.invalid`, emailVerified: true, requiredActions: [] };
    await admin.request(existing ? `${root}/users/${existing.id}` : `${root}/users`, existing ? 'PUT' : 'POST', profile);
    const user = existing ?? (await admin.request<User[]>(`${root}/users?username=${account.username}&exact=true`))[0]!;
    if (!existing || resetPasswords) await admin.request(`${root}/users/${user.id}/reset-password`, 'PUT', { type: 'password', value: account.password, temporary: false });
    await bind(`${root}/users/${user.id}/role-mappings/clients/${api}`, [roles.get(account.role)!]);
  }
  return { realm: realmName, apiAudience: apiClient, clients: configured.map(client => client.clientId), roles: [...roles.keys()], operatorPasswordsReset: resetPasswords };
}
