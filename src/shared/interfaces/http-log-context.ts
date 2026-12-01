import { Injectable, type CallHandler, type ExecutionContext, type NestInterceptor } from '@nestjs/common';
import { Observable } from 'rxjs';
import { ApplicationError } from '../application/application-error';
import { withLogContext } from '../infrastructure/observability/logger';

@Injectable()
export class HttpLogContext implements NestInterceptor {
  intercept(host: ExecutionContext, next: CallHandler) {
    const request = host.switchToHttp().getRequest(); const response = host.switchToHttp().getResponse();
    const supplied = request.headers['x-correlation-id'];
    const count = request.rawHeaders.filter((value: string, index: number) => index % 2 === 0 && value.toLowerCase() === 'x-correlation-id').length;
    if (count > 1 || Array.isArray(supplied) || (supplied !== undefined && !/^[!-~]{1,128}$/.test(supplied))) {
      throw new ApplicationError('INVALID_INPUT', 'Invalid x-correlation-id header');
    }
    const correlationId = supplied ?? crypto.randomUUID(); response.setHeader('X-Correlation-Id', correlationId);
    return new Observable(subscriber => withLogContext({ service: 'api', source: 'http', correlationId },
      () => next.handle().subscribe(subscriber)));
  }
}
