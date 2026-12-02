import { mkdir } from 'node:fs/promises';
import { IsolatedDockerProject } from './lib/isolated-docker-project';

if (process.argv.length > 2) throw new Error('Use test:system with no arguments; services are isolated automatically');
const docker = new IsolatedDockerProject('acceptance', new URL('../tests/system/compose.yaml', import.meta.url));
const directory = new URL('../.system-tests/', import.meta.url); await mkdir(directory, { recursive: true });
const report: Record<string, unknown> = { project: docker.name, startedAt: new Date().toISOString(), stages: [] };
let created = false;
try {
  created = true;
  console.log(`Container system tests: ${docker.name}`);
  await docker.compose(['build', 'tests'], 300000);
  await docker.compose(['up', '--abort-on-container-exit', '--exit-code-from', 'tests', 'tests'], 600000);
  console.log(await docker.compose(['logs', '--no-color', 'tests']));
  (report.stages as string[]).push('containerized TypeScript and discovered tests');
  for (const command of ['test:runtime', 'test:auth:http', 'test:broker:recovery']) {
    const child = Bun.spawn([process.execPath, 'run', command], { stdout: 'inherit', stderr: 'inherit', env: process.env });
    if (await child.exited !== 0) throw new Error(`${command} failed`);
    (report.stages as string[]).push(command);
  }
  report.status = 'passed';
  console.log('Containerized system verification passed.');
} catch (error) { report.status = 'failed'; report.error = error instanceof Error ? error.message : 'System verification failed'; console.error(report.error); process.exitCode = 1; }
finally {
  if (created) { try { await Bun.write(new URL(`${docker.name}-components.log`, directory), await docker.compose(['logs', '--no-color', 'tests'])); } catch {} }
  try { if (created) { await docker.cleanup(); report.cleanedUp = true; } }
  finally { report.finishedAt = new Date().toISOString(); const path = new URL(`${docker.name}.json`, directory);
    await Bun.write(path, JSON.stringify(report,null,2)+'\n'); console.log(`System evidence: ${path.pathname}`); }
}
