import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Req, Res } from '@nestjs/common';
import { ApplicationError } from '../../../shared/application/application-error';
import { DomainError } from '../../../shared/domain/domain-error';
import { WalletService } from '../application/wallet-service';
import { uuidParameter } from '../../../shared/interfaces/http-input';
import { ReconcileWallet } from '../application/reconcile-wallet';
import { logger, logContext } from '../../../shared/infrastructure/observability/logger';
import { metrics } from '../../../shared/infrastructure/observability/metrics';
import { AccessPolicy } from '../../auth/interfaces/authorization-guard';

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ApplicationError('INVALID_INPUT', 'Expected a JSON object');
  return value as Record<string, unknown>;
}

@Controller('wallets')
export class WalletController {
  constructor(@Inject(WalletService) private readonly wallets: WalletService,
    @Inject(ReconcileWallet) private readonly reconciliation: ReconcileWallet) {}

  @Post(':walletId/reconciliation')
  @AccessPolicy('wallets:reconcile', ['operator'])
  @HttpCode(200)
  async reconcile(@Param('walletId') walletId: string, @Body() body: unknown, @Query() query: Record<string, unknown>,
    @Req() request: { rawHeaders: string[]; headers: Record<string, string | string[] | undefined> },
    @Res({ passthrough: true }) response: { setHeader(name: string, value: string): unknown }) {
    const count = request.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === 'x-correlation-id').length;
    const supplied = request.headers['x-correlation-id'];
    if (count > 1 || Array.isArray(supplied) || (supplied !== undefined && !/^[!-~]{1,128}$/.test(supplied))) {
      throw new ApplicationError('INVALID_INPUT', 'Invalid x-correlation-id header');
    }
    const correlationId = supplied ?? logContext().correlationId ?? crypto.randomUUID();
    response.setHeader('X-Correlation-Id', correlationId);
    const unparsedBody = body === undefined && (Number(request.headers['content-length'] ?? 0) > 0 || request.headers['transfer-encoding'] !== undefined);
    if (unparsedBody || Object.keys(query).length || (body !== undefined && Object.keys(object(body)).length)) {
      throw new ApplicationError('INVALID_INPUT', 'Reconciliation accepts no parameters or body fields');
    }
    const id = uuidParameter(walletId, 'walletId');
    const report = await this.reconciliation.execute(id).catch(error => { metrics.reconcile('error'); throw error; });
    metrics.reconcile(report.consistent ? 'consistent' : 'discrepancy');
    logger.log(report.consistent ? 'info' : 'warn', report.consistent ? 'reconciliation_completed' : 'reconciliation_discrepancy',
      { correlationId, walletId: id, consistent: report.consistent, checkedEntries: report.checkedEntries });
    return report;
  }

  @Post()
  @AccessPolicy('wallets:create', ['operator'])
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
    return this.wallets.create(playerId, { amount: initial.amount, currency: initial.currency }, logContext().correlationId);
  }
  @Get(':walletId')
  @AccessPolicy('wallets:read', ['operator', 'provider'], 'wallet')
  get(@Param('walletId') walletId: string) { return this.wallets.get(uuidParameter(walletId, 'walletId')); }

  @Get(':walletId/ledger')
  @AccessPolicy('wallets:ledger:read', ['operator'])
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
