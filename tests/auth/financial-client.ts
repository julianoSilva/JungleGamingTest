import { fixtureIssuer, fixtureJwks } from './signed-fixture';
import { fixtureProviderClients } from './provider-fixture';
// Host-process financial tests use a real JWKS endpoint and the normal production guard.
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json(fixtureJwks) }); server.unref();
process.env.AUTH_ISSUER = fixtureIssuer;
process.env.AUTH_AUDIENCE = 'wagering-api';
process.env.AUTH_JWKS_URI = `${server.url.origin}/jwks`;
process.env.AUTH_PROVIDER_CLIENTS = JSON.stringify(fixtureProviderClients);
export { fixtureFetch as fetch, fixtureAuthorization } from './signed-fixture';
