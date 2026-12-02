import { fixtureJwks } from './signed-fixture';
if (!/^wager-(acceptance|demo|stress)-[a-f0-9]{12}$/.test(process.env.ACCEPTANCE_PROJECT ?? '')) throw new Error('Fixture signing keys require a generated isolated project');
Bun.serve({ hostname: '0.0.0.0', port: 8081, fetch: () => Response.json(fixtureJwks) });
