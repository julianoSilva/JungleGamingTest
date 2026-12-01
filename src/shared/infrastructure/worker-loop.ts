import { logger, safeErrorCode } from './observability/logger';

export async function runWorkerLoop(name: string, poll: () => Promise<boolean>, signal: AbortSignal) {
  while (!signal.aborted) {
    let delay = 250;
    try { if (await poll()) continue; }
    catch (error) {
      logger.log('warn', 'background_worker_failed', { stage: name, code: safeErrorCode(error) });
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
