import { fixtureIssuer, fixtureJwks } from './signed-fixture';
// Host-process financial tests use a real JWKS endpoint and the normal production guard.
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json(fixtureJwks) }); server.unref();
process.env.AUTH_ISSUER = fixtureIssuer;
process.env.AUTH_AUDIENCE = 'wagering-api';
process.env.AUTH_JWKS_URI = `${server.url.origin}/jwks`;
export { fixtureFetch as fetch, fixtureAuthorization } from './signed-fixture';
