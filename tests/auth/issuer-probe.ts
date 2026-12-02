import assert from 'node:assert/strict';
// Run on the isolated Compose network: the issuer stays canonical even over internal transport.
const canonical = process.argv[2]!;
const response = await fetch('http://keycloak:8080/realms/master/.well-known/openid-configuration', { signal: AbortSignal.timeout(5000) });
assert.equal(response.status, 200);
const discovery = await response.json() as { issuer: string };
assert.equal(discovery.issuer, `${canonical}/realms/master`);
const keys = await fetch('http://keycloak:8080/realms/master/protocol/openid-connect/certs', { signal: AbortSignal.timeout(5000) });
assert.equal(keys.status, 200); assert.ok((await keys.json() as { keys: unknown[] }).keys.length > 0);
console.log(JSON.stringify({ issuer: discovery.issuer, internalSigningKeysReachable: true }));
