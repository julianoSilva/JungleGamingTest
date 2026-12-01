import { Body, Controller, Get, Inject, Param, Post, Query } from '@nestjs/common';
import { ApplicationError } from '../../../shared/application/application-error';
import { DomainError } from '../../../shared/domain/domain-error';
import { WalletService } from '../application/wallet-service';
import { uuidParameter } from '../../../shared/interfaces/http-input';

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ApplicationError('INVALID_INPUT', 'Expected a JSON object');
  return value as Record<string, unknown>;
}

@Controller('wallets')
export class WalletController {
  constructor(@Inject(WalletService) private readonly wallets: WalletService) {}

  @Post()
  create(@Body() input: unknown) {
    const body = object(input);
    const playerId = uuidParameter(body.playerId, 'playerId');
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
  get(@Param('walletId') walletId: string) { return this.wallets.get(uuidParameter(walletId, 'walletId')); }

  @Get(':walletId/ledger')
  ledger(@Param('walletId') walletId: string, @Query() query: Record<string, unknown>) {
    if (Object.keys(query).some((key) => !['limit', 'cursor'].includes(key)) ||
      (query.cursor !== undefined && typeof query.cursor !== 'string') ||
      (query.limit !== undefined && (typeof query.limit !== 'string' || !/^[1-9]\d{0,2}$/.test(query.limit)))) {
      throw new ApplicationError('INVALID_INPUT', 'Expected cursor and an integer limit from 1 to 100');
    }
    const limit = query.limit === undefined ? 50 : Number(query.limit);
    if (limit > 100) throw new ApplicationError('INVALID_INPUT', 'limit must be between 1 and 100');
    return this.wallets.ledger(uuidParameter(walletId, 'walletId'), query.cursor as string | undefined, limit);
  }
}
