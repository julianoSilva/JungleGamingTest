import { ApplicationError } from '../application/application-error';

export async function runWorkerLoop(name: string, poll: () => Promise<boolean>, signal: AbortSignal) {
  while (!signal.aborted) {
    let delay = 250;
    try { if (await poll()) continue; }
    catch (error) {
      console.warn(JSON.stringify({ event: 'background_worker_failure', worker: name,
        code: error instanceof ApplicationError ? error.code : error instanceof Error ? error.name : 'UNKNOWN_ERROR' }));
      delay = 1000;
    }
    if (signal.aborted) break;
    await new Promise<void>((resolve) => {
      const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
      const timer = setTimeout(done, delay); signal.addEventListener('abort', done, { once: true });
      if (signal.aborted) done();
    });
  }
}
