import { credentialsFromEnvironment } from '../infra/keycloak/realm';
import { exchangeToken } from './lib/keycloak-token';
try {
  const args = process.argv.slice(2); const c = credentialsFromEnvironment();
  const secrets: Record<string, string> = { 'provider-a': c.providerA, 'provider-b': c.providerB, 'wagering-monitor': c.monitor };
  if (args.length === 1 && args[0] === '--help') console.log('Use auth:token provider-a|provider-b|wagering-monitor. Prints a sensitive token response to stdout; do not log or commit it.');
  else {
    if (args.length !== 1 || !Object.hasOwn(secrets, args[0]!)) throw new Error('Choose a configured service client');
    const result = await exchangeToken(process.env.KEYCLOAK_ADMIN_URL ?? process.env.KEYCLOAK_PUBLIC_URL ?? 'http://localhost:8080',
      { grant_type: 'client_credentials', client_id: args[0]!, client_secret: secrets[args[0]!]! });
    console.log(JSON.stringify(result));
  }
} catch { console.error('Token acquisition failed. Check the service client, configured secret and local realm readiness.'); process.exitCode = 1; }
