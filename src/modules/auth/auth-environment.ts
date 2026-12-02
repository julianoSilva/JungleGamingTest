export interface AuthEnvironment { issuer: string; audience: string; jwksUri: string; providers: Readonly<Record<string, string>> }
export function loadAuthEnvironment(env: NodeJS.ProcessEnv = process.env): AuthEnvironment {
  function endpoint(value: string) {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search || value.endsWith('/')) throw new Error('Invalid authentication endpoint configuration');
    if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]', 'keycloak', 'test-jwks'].includes(url.hostname)) throw new Error('Authentication endpoints require HTTPS outside the local development network');
    return value;
  }
  const issuer = endpoint(env.AUTH_ISSUER ?? `${env.KEYCLOAK_PUBLIC_URL ?? 'http://localhost:8080'}/realms/wagering`);
  const audience = env.AUTH_AUDIENCE ?? 'wagering-api';
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(audience)) throw new Error('Invalid authentication audience configuration');
  const jwksUri = endpoint(env.AUTH_JWKS_URI ?? `${issuer}/protocol/openid-connect/certs`);
  const providers: unknown = env.AUTH_PROVIDER_CLIENTS === undefined ? { 'provider-a': 'provider-a', 'provider-b': 'provider-b' } : JSON.parse(env.AUTH_PROVIDER_CLIENTS);
  if (!providers || typeof providers !== 'object' || Array.isArray(providers) || Object.entries(providers).some(([client, provider]) =>
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(client) || ['wagering-operator', 'wagering-monitor', 'wagering-api'].includes(client) ||
    typeof provider !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(provider))) throw new Error('Invalid provider client configuration');
  return Object.freeze({ issuer, audience, jwksUri, providers: Object.freeze({ ...providers as Record<string, string> }) });
}
