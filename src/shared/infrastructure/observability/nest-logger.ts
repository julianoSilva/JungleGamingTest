import type { LoggerService } from '@nestjs/common';
import { logger, safeErrorCode, withLogContext } from './logger';
import type { LogLevel } from '../../application/operational-logger';

/** Nest can pass raw error objects and arbitrary messages; do not serialize them. */
export class NestOperationalLogger implements LoggerService {
  constructor(private readonly service: 'api' | 'worker') {}
  private emit(level: LogLevel, error?: unknown) {
    withLogContext({ service: this.service }, () => logger.log(level, 'framework_event',
      { stage: 'framework', ...(error === undefined ? {} : { code: safeErrorCode(error) }) }));
  }
  log(_message: unknown) { this.emit('info'); }
  warn(_message: unknown) { this.emit('warn'); }
  error(error: unknown) { this.emit('error', error); }
  debug(_message: unknown) { this.emit('debug'); }
  verbose(_message: unknown) { this.emit('debug'); }
  fatal(error: unknown) { this.emit('error', error); }
}
