import { buildSqsTrust } from './lib/sqs-trust';

const path = process.argv[2];
if (!path || process.argv.length !== 3) throw new Error('Usage: bun run auth:sqs:policies <trust-config.json>');
// Reviewable output only. Attaching role policies and IAM role trust is a deployment responsibility.
console.log(JSON.stringify(buildSqsTrust(await Bun.file(path).json()), null, 2));
