import { ApplicationError } from '../application/application-error';

export function uuidParameter(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new ApplicationError('INVALID_INPUT', `${field} must be a UUID`);
  }
  return value.toLowerCase();
}
export function transactionParameter(value: unknown, field: string, provider = false): string {
  if (provider && value === '__internal__') return value;
  const pattern = provider ? /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/ : /^[A-Za-z0-9][A-Za-z0-9:._/-]{0,127}$/;
  if (typeof value !== 'string' || !pattern.test(value)) throw new ApplicationError('INVALID_INPUT', `Invalid ${field}`);
  return value;
}
