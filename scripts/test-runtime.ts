import { runRuntimeAcceptance } from '../tests/runtime/acceptance';

try { await runRuntimeAcceptance(); }
catch (error) { console.error(error instanceof Error ? error.message : 'Runtime acceptance failed'); process.exitCode = 1; }
