import { Client } from 'pg';
import { ListQueuesCommand, SQSClient } from '@aws-sdk/client-sqs';

// The default `bun test` remains usable for fast unit-only development.
// This entry point requires services so a green run cannot silently skip them.
const databaseUrl = process.env.TEST_DATABASE_URL;
const endpoint = process.env.TEST_SQS_ENDPOINT;
if (!databaseUrl || !endpoint) {
  console.error('test:system requires TEST_DATABASE_URL and TEST_SQS_ENDPOINT. See docs/TESTING.md.');
  process.exit(1);
}
let valid = false;
try {
  valid = ['postgres:', 'postgresql:'].includes(new URL(databaseUrl).protocol) &&
    ['http:', 'https:'].includes(new URL(endpoint).protocol) &&
    ['localhost', '127.0.0.1', '[::1]'].includes(new URL(endpoint).hostname);
} catch { /* Report configuration errors without echoing connection strings. */ }
if (!valid) {
  console.error('Use a PostgreSQL test admin connection and a local LocalStack endpoint.'); process.exit(1);
}
const database = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 3000 });
const sqs = new SQSClient({ endpoint, region: 'us-east-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
  maxAttempts: 1, requestHandler: { connectionTimeout: 2000, requestTimeout: 3000 } });
let available = false;
try {
  const checks = await Promise.allSettled([
    database.connect().then(() => database.query('SELECT 1')),
    sqs.send(new ListQueuesCommand({ MaxResults: 1 })),
  ]);
  available = checks.every(result => result.status === 'fulfilled');
  checks.forEach((result, index) => {
    if (result.status === 'rejected') console.error(`${index === 0 ? 'PostgreSQL' : 'LocalStack'} preflight failed. Start local infrastructure and check the test settings.`);
  });
} finally { sqs.destroy(); await database.end(); }
if (!available) process.exit(1);
// Real Keycloak acceptance is required, not an optional skipped test or a fixture-only sign-off.
for (const args of [['run', 'typecheck'], ['test'], ['run', 'test:auth:http']]) {
  const result = await Bun.spawn([process.execPath, ...args], { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit', env: process.env }).exited;
  if (result !== 0) process.exit(result);
}
