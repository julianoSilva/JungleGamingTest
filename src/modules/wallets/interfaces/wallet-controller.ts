import { ArgumentsHost, Body, Catch, Controller, Get, Inject, Param,
  Post, Query, UseFilters, type ExceptionFilter } from '@nestjs/common';
import { ApplicationError } from '../../../shared/application/application-error';
import { DomainError } from '../../../shared/domain/domain-error';
import { WalletService } from '../application/wallet-service';

@Catch(ApplicationError, DomainError)
export class WalletExceptionFilter implements ExceptionFilter {
  catch(error: ApplicationError | DomainError, host: ArgumentsHost) {
    const status = error instanceof DomainError ? 400 : {
      INVALID_INPUT: 400, INVALID_CURSOR: 400, WALLET_NOT_FOUND: 404, WALLET_EXISTS: 409,
      STORAGE_UNAVAILABLE: 503, STORAGE_FAILURE: 500,
      EXTERNAL_TRANSACTION_CONFLICT: 409, TRANSACTION_NOT_FOUND: 404,
      INBOX_CONFLICT: 409,
    }[error.code];
    host.switchToHttp().getResponse().status(status).json({ statusCode: status, code: error.code, message: error.message });
  }
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ApplicationError('INVALID_INPUT', 'Expected a JSON object');
  return value as Record<string, unknown>;
}
function uuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new ApplicationError('INVALID_INPUT', `${field} must be a UUID`);
  }
  return value.toLowerCase();
}

@Controller('wallets')
@UseFilters(WalletExceptionFilter)
export class WalletController {
  constructor(@Inject(WalletService) private readonly wallets: WalletService) {}

  @Post()
  create(@Body() input: unknown) {
    const body = object(input);
    const playerId = uuid(body.playerId, 'playerId');
    const initial = object(body.initialBalance);
    if (Object.keys(body).some((key) => !['playerId', 'initialBalance'].includes(key)) ||
      Object.keys(initial).some((key) => !['amount', 'currency'].includes(key)) ||
      typeof initial.amount !== 'string' || typeof initial.currency !== 'string') {
      throw new ApplicationError('INVALID_INPUT', 'Expected playerId and initialBalance with decimal-string amount and currency');
    }
    if (initial.currency !== 'BRL') throw new DomainError('CURRENCY_MISMATCH', 'Only BRL is supported by the API');
    return this.wallets.create(playerId, { amount: initial.amount, currency: initial.currency });
  }
  @Get(':walletId')
  get(@Param('walletId') walletId: string) { return this.wallets.get(uuid(walletId, 'walletId')); }

  @Get(':walletId/ledger')
  ledger(@Param('walletId') walletId: string, @Query() query: Record<string, unknown>) {
    if (Object.keys(query).some((key) => !['limit', 'cursor'].includes(key)) ||
      (query.cursor !== undefined && typeof query.cursor !== 'string') ||
      (query.limit !== undefined && (typeof query.limit !== 'string' || !/^[1-9]\d{0,2}$/.test(query.limit)))) {
      throw new ApplicationError('INVALID_INPUT', 'Expected cursor and an integer limit from 1 to 100');
    }
    const limit = query.limit === undefined ? 50 : Number(query.limit);
    if (limit > 100) throw new ApplicationError('INVALID_INPUT', 'limit must be between 1 and 100');
    return this.wallets.ledger(uuid(walletId, 'walletId'), query.cursor as string | undefined, limit);
  }
}
