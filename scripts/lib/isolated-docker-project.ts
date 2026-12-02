import { fileURLToPath } from 'node:url';

export const isolatedProjectPattern = /^wager-(acceptance|demo|stress)-[a-f0-9]{12}$/;
export class IsolatedDockerProject {
  readonly name: string;
  readonly composeFile: string;
  private readonly generatedName: string;
  private readonly environment: Record<string, string | undefined>;
  constructor(kind: 'acceptance' | 'demo' | 'stress', composeFile: URL, overrides: Record<string, string> = {}) {
    this.name = `wager-${kind}-${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
    this.generatedName = this.name;
    this.composeFile = fileURLToPath(composeFile);
    this.environment = { ...process.env, ...overrides, ACCEPTANCE_PROJECT: this.name, ISOLATED_PROJECT: this.name, STRESS_PROJECT: this.name };
  }
  async command(args: string[], timeout = 180_000): Promise<string> {
    const child = Bun.spawn(['docker', ...args], { env: this.environment, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const stdout = new Response(child.stdout).text(); const stderr = new Response(child.stderr).text();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const code = await Promise.race([child.exited, new Promise<never>((_, reject) => {
        timer = setTimeout(() => { child.kill(); reject(new Error(`Docker command timed out: ${args.slice(0, 2).join(' ')}`)); }, timeout);
      })]);
      const [output, errors] = await Promise.all([stdout, stderr]);
      if (code !== 0) throw new Error(`Docker command failed (${code}): ${errors.slice(-4000)}${output.slice(-2000)}`);
      return output.trim();
    } finally { clearTimeout(timer); }
  }
  compose(args: string[], timeout?: number) { return this.command(['compose', '-p', this.name, '-f', this.composeFile, ...args], timeout); }
  async ids(service: string) { return (await this.compose(['ps', '-a', '-q', service])).split(/\s+/).filter(Boolean); }
  async inspect(id: string) { return JSON.parse(await this.command(['inspect', id]))[0] as { Id: string; State: { Running: boolean; ExitCode: number; Pid: number; StartedAt: string }; Config: { Cmd: string[] }; NetworkSettings: { Networks: Record<string, { IPAddress: string }> } }; }
  async endpoint(id: string, port: number) {
    const bindings = JSON.parse(await this.command(['inspect', '--format', '{{json .NetworkSettings.Ports}}', id])) as Record<string, { HostPort: string }[]>;
    const binding = bindings[`${port}/tcp`]?.[0]; if (!binding) throw new Error('Missing isolated host port');
    return `http://127.0.0.1:${binding.HostPort}`;
  }
  async cleanup() {
    if (!isolatedProjectPattern.test(this.name) || this.name !== this.generatedName) throw new Error('Refusing cleanup outside generated isolated project');
    await this.compose(['down', '--volumes', '--remove-orphans'], 60_000);
  }
}
