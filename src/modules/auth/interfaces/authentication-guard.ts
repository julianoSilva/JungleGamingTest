import { Inject, Injectable, SetMetadata, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtAuthenticator, AuthenticationFailure } from '../infrastructure/jwt-authenticator';

export const PUBLIC_ENDPOINT = 'wagering:public-endpoint';
export const PublicEndpoint = () => SetMetadata(PUBLIC_ENDPOINT, true);
@Injectable()
export class AuthenticationGuard implements CanActivate {
  constructor(@Inject(JwtAuthenticator) private readonly authenticator: JwtAuthenticator, @Inject(Reflector) private readonly reflector: Reflector) {}
  async canActivate(context: ExecutionContext) {
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC_ENDPOINT, [context.getHandler(), context.getClass()])) return true;
    const request = context.switchToHttp().getRequest(); const response = context.switchToHttp().getResponse();
    const count = (name: string) => request.rawHeaders.filter((value: string, i: number) => i % 2 === 0 && value.toLowerCase() === name).length;
    const supplied = request.headers['x-correlation-id'];
    response.setHeader('X-Correlation-Id', count('x-correlation-id') === 1 && typeof supplied === 'string' && /^[!-~]{1,128}$/.test(supplied) ? supplied : crypto.randomUUID());
    try {
      const header = request.headers.authorization;
      if (count('authorization') !== 1 || typeof header !== 'string' || header.length > 16391) throw new AuthenticationFailure();
      const match = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(header);
      if (!match) throw new AuthenticationFailure();
      Object.defineProperty(request, 'principal', { value: await this.authenticator.authenticate(match[1]!), writable: false, enumerable: false });
      return true;
    } catch (error) {
      if (error instanceof AuthenticationFailure && error.code === 'AUTHENTICATION_REQUIRED') response.setHeader('WWW-Authenticate', 'Bearer');
      throw error;
    }
  }
}
