export const realmName = 'wagering';
export const apiClient = 'wagering-api';
export const managedBy = 'wagering-local-auth-v1';
export const permissions = ['transactions:submit', 'transactions:read', 'wallets:read', 'wallets:create', 'wallets:ledger:read', 'wallets:reconcile', 'metrics:read'] as const;
export const applicationRoles: Record<string, string[]> = {
  provider: ['transactions:submit', 'transactions:read', 'wallets:read'],
  'operator-viewer': ['transactions:read', 'wallets:read', 'wallets:ledger:read'],
  'operator-manager': ['operator-viewer', 'wallets:create', 'wallets:reconcile'],
  monitor: ['metrics:read'],
};
export interface RealmCredentials { providerA: string; providerB: string; monitor: string; viewer: string; manager: string; redirectUri: string }
export function credentialsFromEnvironment(env = process.env): RealmCredentials {
  return { providerA: env.KEYCLOAK_PROVIDER_A_SECRET ?? 'provider-a-local', providerB: env.KEYCLOAK_PROVIDER_B_SECRET ?? 'provider-b-local',
    monitor: env.KEYCLOAK_MONITOR_SECRET ?? 'monitor-local', viewer: env.KEYCLOAK_VIEWER_PASSWORD ?? 'viewer-local',
    manager: env.KEYCLOAK_MANAGER_PASSWORD ?? 'manager-local', redirectUri: env.KEYCLOAK_OPERATOR_REDIRECT_URI ?? 'http://127.0.0.1:8400/callback' };
}
export function validateCredentials(c: RealmCredentials) {
  for (const value of [c.providerA, c.providerB, c.monitor, c.viewer, c.manager]) if (!value || value.length > 2000) throw new Error('Missing or invalid local identity credential');
  const redirect = new URL(c.redirectUri);
  if (redirect.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(redirect.hostname) || redirect.username || redirect.password ||
      redirect.search || redirect.hash || redirect.pathname !== '/callback') throw new Error('Operator redirect must be an exact local HTTP /callback URL');
}
function claim(name: string, value: string) {
  return { name, protocol: 'openid-connect', protocolMapper: 'oidc-hardcoded-claim-mapper', consentRequired: false,
    config: { 'claim.name': name, 'claim.value': value, 'jsonType.label': 'String', 'access.token.claim': 'true', 'id.token.claim': 'false', 'userinfo.token.claim': 'false' } };
}
export function clients(c: RealmCredentials) {
  validateCredentials(c);
  const common = { enabled: true, protocol: 'openid-connect', fullScopeAllowed: false, directAccessGrantsEnabled: false,
    implicitFlowEnabled: false, standardFlowEnabled: false, serviceAccountsEnabled: false, publicClient: false,
    defaultClientScopes: ['roles'], optionalClientScopes: [], redirectUris: [] as string[], webOrigins: [] as string[],
    attributes: { 'wagering.managed-by': managedBy },
  };
  const audience = { name: 'wagering-api-audience', protocol: 'openid-connect', protocolMapper: 'oidc-audience-mapper', consentRequired: false,
    config: { 'included.client.audience': apiClient, 'access.token.claim': 'true', 'id.token.claim': 'false' } };
  return [
    { ...common, clientId: apiClient, bearerOnly: true, protocolMappers: [] },
    ...[{ clientId: 'provider-a', secret: c.providerA }, { clientId: 'provider-b', secret: c.providerB }].map(provider => ({
      ...common, ...provider, clientAuthenticatorType: 'client-secret', serviceAccountsEnabled: true,
      protocolMappers: [audience, claim('caller_type', 'provider'), claim('provider_id', provider.clientId)] })),
    { ...common, clientId: 'wagering-monitor', secret: c.monitor, clientAuthenticatorType: 'client-secret', serviceAccountsEnabled: true,
      protocolMappers: [audience, claim('caller_type', 'monitor')] },
    { ...common, clientId: 'wagering-operator', publicClient: true, standardFlowEnabled: true, redirectUris: [c.redirectUri],
      attributes: { ...common.attributes, 'pkce.code.challenge.method': 'S256' }, protocolMappers: [audience, claim('caller_type', 'operator')] },
  ];
}
