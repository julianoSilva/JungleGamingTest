import { credentialsFromEnvironment } from '../infra/keycloak/realm';
import { KeycloakAdmin } from './lib/keycloak-admin';
import { provisionKeycloak } from './lib/provision-keycloak';

try {
  const args = process.argv.slice(2);
  if (args.length > 1 || args.some(arg => !['--reset-local-passwords', '--help'].includes(arg))) throw new Error('Use auth:setup [--reset-local-passwords]');
  if (args.includes('--help')) console.log('Reconciles the managed local wagering realm, clients, claims and roles. Preserves existing operator passwords unless --reset-local-passwords is supplied.');
  else {
    const admin = new KeycloakAdmin(process.env.KEYCLOAK_ADMIN_URL ?? process.env.KEYCLOAK_PUBLIC_URL ?? 'http://localhost:8080', process.env.KEYCLOAK_ADMIN_USERNAME ?? 'admin', process.env.KEYCLOAK_ADMIN_PASSWORD ?? 'admin-local');
    const result = await provisionKeycloak(admin, credentialsFromEnvironment(), args.includes('--reset-local-passwords'));
    console.log(JSON.stringify(result, null, 2));
  }
} catch { console.error('Local Keycloak provisioning failed. Check readiness, administrator credentials and managed-realm ownership. No credentials or tokens are logged.'); process.exitCode = 1; }
