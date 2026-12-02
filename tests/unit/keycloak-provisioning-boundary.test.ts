import { expect, test } from 'bun:test';
import { localKeycloakUrl } from '../../scripts/lib/keycloak-admin';
import { credentialsFromEnvironment, validateCredentials } from '../../infra/keycloak/realm';
import { operatorAuthorization } from '../../scripts/lib/keycloak-token';

test.each(['https://example.com', 'file:///etc/passwd', 'http://localhost@evil.example', 'http://user:password@localhost:8080',
  'http://localhost:8080/?credential=secret', 'http://localhost:8080/#fragment', 'http://localhost:8080/other'])('local provisioning rejects unsafe administrator target %s', url => {
  expect(() => localKeycloakUrl(url)).toThrow();
});
test.each(['https://example.com/callback', 'http://127.0.0.1:8400/*', 'http://127.0.0.1:8400/callback?next=other', 'http://user:password@localhost:8400/callback'])('operator callback requires an exact local allowlisted path: %s', redirectUri => {
  expect(() => validateCredentials({ ...credentialsFromEnvironment({}), redirectUri })).toThrow();
});
test('a mismatched callback state is rejected before code exchange', async () => {
  const flow = operatorAuthorization('http://localhost:8080', 'http://127.0.0.1:8400/callback');
  await expect(flow.complete('not-a-code', 'incorrect-state')).rejects.toThrow('Invalid authorization callback state');
});
