import { expect, test } from 'bun:test';
import { isolatedProjectPattern, IsolatedDockerProject } from '../../scripts/lib/isolated-docker-project';

class RecordingProject extends IsolatedDockerProject {
  constructor(kind: 'acceptance' | 'demo' | 'stress' = 'acceptance') { super(kind, new URL('../runtime/compose.yaml', import.meta.url)); }
  readonly commands: string[][] = [];
  override async compose(args: string[]) { this.commands.push(args); return ''; }
}
test('Docker runtime acceptance creates a narrowly named project and scopes cleanup to it', async () => {
  const project = new RecordingProject(); expect(project.name).toMatch(isolatedProjectPattern);
  await project.cleanup(); expect(project.commands).toEqual([['down', '--volumes', '--remove-orphans']]);
});

test('demo cleanup is scoped to its own generated project even if changed to another valid project name', async () => {
  const project = new RecordingProject('demo'); expect(project.name).toMatch(/^wager-demo-/);
  await project.cleanup(); expect(project.commands).toHaveLength(1);
  Object.defineProperty(project, 'name', { value: 'wager-demo-012345abcdef' });
  await expect(project.cleanup()).rejects.toThrow('Refusing cleanup'); expect(project.commands).toHaveLength(1);
});

test('stress resources use their own generated project and reject cross-project cleanup', async () => {
  const project = new RecordingProject('stress'); expect(project.name).toMatch(/^wager-stress-/);
  await project.cleanup(); expect(project.commands).toHaveLength(1);
  Object.defineProperty(project, 'name', { value: 'wager-acceptance-012345abcdef' });
  await expect(project.cleanup()).rejects.toThrow('Refusing cleanup'); expect(project.commands).toHaveLength(1);
});
test.each(['junglegamingtest', 'wager-acceptance-short', 'wager-acceptance-012345abcdef;other'])('runtime cleanup rejects an unrelated or malformed project: %s', async name => {
  const project = new RecordingProject(); Object.defineProperty(project, 'name', { value: name });
  await expect(project.cleanup()).rejects.toThrow('Refusing cleanup'); expect(project.commands).toEqual([]);
});
