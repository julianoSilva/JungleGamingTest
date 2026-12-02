import { Body, Controller, Get, Inject, Param, Post, Req, Res } from '@nestjs/common';
import { ApplicationError } from '../../../shared/application/application-error';
import { uuidParameter, transactionParameter } from '../../../shared/interfaces/http-input';
import { ProcessWager } from '../application/process-wager';
import { WAGER_TRANSACTION_READER, type WagerTransactionReader } from '../application/wager-transaction-reader';
import { SUBMISSION_HTTP_STATUS } from './wager-http-contract';
import { logContext } from '../../../shared/infrastructure/observability/logger';
import { AccessPolicy } from '../../auth/interfaces/authorization-guard';
import { AuthorizationService } from '../../auth/application/authorization-service';
import type { AuthenticatedPrincipal } from '../../auth/application/principal';

interface RequestHeaders { rawHeaders: string[]; headers: Record<string, string | string[] | undefined>; principal: AuthenticatedPrincipal }
interface ResponseStatus { status(code: number): unknown; setHeader(name: string, value: string): unknown }

function header(request: RequestHeaders, name: string, required = false): string | undefined {
  const count = request.rawHeaders.filter((_, index) => index % 2 === 0 && request.rawHeaders[index]!.toLowerCase() === name).length;
  const value = request.headers[name];
  if (count > 1 || Array.isArray(value) || (required && count !== 1)) {
    throw new ApplicationError('INVALID_INPUT', `Expected exactly one ${name} header`);
  }
  return value;
}

@Controller()
export class WagerController {
  constructor(@Inject(ProcessWager) private readonly processWager: ProcessWager,
    @Inject(WAGER_TRANSACTION_READER) private readonly transactions: WagerTransactionReader,
    @Inject(AuthorizationService) private readonly access: AuthorizationService) {}

  @Post('wagering/transactions')
  @AccessPolicy('transactions:submit', ['provider'], 'submission')
  async submit(@Body() body: unknown, @Req() request: RequestHeaders, @Res({ passthrough: true }) response: ResponseStatus) {
    const key = header(request, 'idempotency-key', true);
    const supplied = header(request, 'x-correlation-id');
    if (supplied !== undefined && !/^[!-~]{1,128}$/.test(supplied)) throw new ApplicationError('INVALID_INPUT', 'Invalid x-correlation-id header');
    const correlationId = supplied ?? logContext().correlationId ?? crypto.randomUUID();
    response.setHeader('X-Correlation-Id', correlationId);
    const result = await this.processWager.execute(body, key, { correlationId,
      authorizeExisting: resource => this.access.storedTransaction(request.principal, resource) });
    response.status(SUBMISSION_HTTP_STATUS[result.status]);
    return result;
  }
  @Get('wagering/transactions/:transactionId')
  @AccessPolicy('transactions:read', ['operator', 'provider'], 'transaction')
  byId(@Param('transactionId') id: string) { return this.transactions.byId(uuidParameter(id, 'transactionId')); }

  @Get('providers/:providerId/wagering/transactions/:externalTransactionId')
  @AccessPolicy('transactions:read', ['operator', 'provider'], 'external-transaction')
  byExternal(@Param('providerId') provider: string, @Param('externalTransactionId') external: string) {
    return this.transactions.byExternal(transactionParameter(provider, 'providerId', true), transactionParameter(external, 'externalTransactionId'));
  }
}
