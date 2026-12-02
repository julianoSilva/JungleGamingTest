import { expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';

test.each([
  { name: 'missing database', database: undefined, endpoint: 'http://localhost:4566' },
  { name: 'missing broker', database: 'postgresql://test:test@localhost/test', endpoint: undefined },
  { name: 'malformed database', database: 'invalid-secret-connection-string', endpoint: 'http://localhost:4566' },
  { name: 'remote broker', database: 'postgresql://test:test@localhost/test', endpoint: 'https://example.com' },
])('component test command fails closed before running tests: $name', async ({ database, endpoint }) => {
  const child = Bun.spawn([process.execPath, fileURLToPath(new URL('../../scripts/test-components.ts', import.meta.url))], {
    env: { ...process.env, TEST_DATABASE_URL: database, TEST_SQS_ENDPOINT: endpoint },
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(code).toBe(1); expect(stdout).not.toContain('tsc --noEmit'); expect(stderr).not.toContain('invalid-secret-connection-string');
  expect(stderr).toMatch(/requires TEST_DATABASE_URL|Use a PostgreSQL test admin connection/);
});

test('container system command rejects external targets before Docker startup', async () => {
  const child = Bun.spawn([process.execPath, fileURLToPath(new URL('../../scripts/test-system.ts', import.meta.url)), '--url', 'https://example.com'],
    { stdout:'pipe',stderr:'pipe' });
  const [code,stderr] = await Promise.all([child.exited,new Response(child.stderr).text(),new Response(child.stdout).text()]);
  expect(code).toBe(1); expect(stderr).toContain('services are isolated automatically');
});
