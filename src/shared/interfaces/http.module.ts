import { Catch, HttpException, Module, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import { APP_FILTER, APP_INTERCEPTOR } from '@nestjs/core';
import { HttpLogContext } from './http-log-context';
import { logger, safeErrorCode } from '../infrastructure/observability/logger';
import { ApplicationError } from '../application/application-error';
import { DomainError } from '../domain/domain-error';
import { HTTP_ERROR_STATUS } from './http-error-status';

@Catch()
class HttpErrorFilter implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse();
    if (!response.getHeader('X-Correlation-Id')) response.setHeader('X-Correlation-Id', crypto.randomUUID());
    logger.log('warn', 'processing_failed', { stage: 'http', code: safeErrorCode(error),
      correlationId: response.getHeader('X-Correlation-Id') });
    if (error instanceof ApplicationError || error instanceof DomainError) {
      const statusCode = HTTP_ERROR_STATUS[error.code];
      return response.status(statusCode).json({ statusCode, code: error.code, message: error.message });
    }
    const parserStatus = error && typeof error === 'object' && 'status' in error ? error.status : undefined;
    if (error instanceof HttpException || parserStatus === 400 || parserStatus === 413) {
      const statusCode = error instanceof HttpException ? error.getStatus() : parserStatus as number;
      // Keep the established readiness payload. It contains dependency booleans, not database errors.
      if (error instanceof HttpException && statusCode === 503) return response.status(statusCode).json(error.getResponse());
      const code = statusCode === 404 ? 'NOT_FOUND' : statusCode < 500 ? 'INVALID_INPUT' : 'INTERNAL_ERROR';
      return response.status(statusCode).json({ statusCode, code,
        message: statusCode === 404 ? 'Route not found' : statusCode < 500 ? 'Invalid HTTP request' : 'Internal server error' });
    }
    return response.status(500).json({ statusCode: 500, code: 'INTERNAL_ERROR', message: 'Internal server error' });
  }
}

@Module({ providers: [{ provide: APP_FILTER, useClass: HttpErrorFilter }, { provide: APP_INTERCEPTOR, useClass: HttpLogContext }] })
export class HttpModule {}
