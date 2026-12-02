import { parseOptions } from '../tests/stress/options';
import { scenarios, scenarioId } from '../tests/stress/catalog';
try {
  const options = parseOptions(process.argv.slice(2));
  if (options.help) console.log('bun run test:stress [--profile quick|full] [--operations 1000] [--concurrency 20] [--seed 2026] [--duration 30] [--drain-timeout 90] [--scenarios 1,7,25-30] [--list]\nbun run test:load [--duration 600] [--concurrency 50]\nAll runs create disposable local Docker services; no existing endpoint is accepted.');
  else if (options.list) scenarios.forEach((name, index) => console.log(`${scenarioId(index)} ${name}`));
  else { const { runStress } = await import('../tests/stress/runner'); await runStress(options); }
} catch (error) { console.error(error instanceof Error ? error.message : 'Stress suite failed'); process.exitCode = 1; }
