export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export interface OperationalLogger {
  log(level: LogLevel, event: string, fields?: Record<string, unknown>): void;
}
