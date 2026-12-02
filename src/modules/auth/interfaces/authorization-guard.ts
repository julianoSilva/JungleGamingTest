import { Inject, Injectable, SetMetadata, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ApplicationError } from '../../../shared/application/application-error';
import { uuidParameter, transactionParameter } from '../../../shared/interfaces/http-input';
import type { AuthenticatedPrincipal, Permission } from '../application/principal';
import { AuthorizationService, accessDenied } from '../application/authorization-service';
import { PUBLIC_ENDPOINT } from './authentication-guard';

type Resource = 'wallet' | 'submission' | 'transaction' | 'external-transaction';
interface Policy { permission: Permission; callers: readonly AuthenticatedPrincipal['callerType'][]; resource?: Resource }
const POLICY = 'wagering:access-policy';
export const AccessPolicy = (permission: Permission, callers: Policy['callers'], resource?: Resource) => SetMetadata(POLICY, { permission, callers, ...(resource ? { resource } : {}) } satisfies Policy);
@Injectable()
export class AuthorizationGuard implements CanActivate {
  constructor(@Inject(AuthorizationService) private readonly access: AuthorizationService, @Inject(Reflector) private readonly reflector: Reflector) {}
  async canActivate(context: ExecutionContext) {
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC_ENDPOINT, [context.getHandler(), context.getClass()])) return true;
    const request = context.switchToHttp().getRequest(); const principal = request.principal as AuthenticatedPrincipal;
    const policy = this.reflector.getAllAndOverride<Policy>(POLICY, [context.getHandler(), context.getClass()]);
    if (!policy || !principal) accessDenied();
    this.access.permission(principal, policy.permission, policy.callers);
    switch (policy.resource) {
      case 'wallet': await this.access.wallet(principal, uuidParameter(request.params.walletId, 'walletId')); break;
      case 'transaction': await this.access.transaction(principal, uuidParameter(request.params.transactionId, 'transactionId')); break;
      case 'external-transaction': await this.access.externalTransaction(principal, transactionParameter(request.params.providerId, 'providerId', true), transactionParameter(request.params.externalTransactionId, 'externalTransactionId')); break;
      case 'submission': {
        const body = request.body;
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ApplicationError('INVALID_INPUT', 'Expected a JSON object');
        const provider = transactionParameter(body.providerId, 'providerId', true);
        const wallet = uuidParameter(body.walletId, 'walletId');
        this.access.provider(principal, provider); await this.access.wallet(principal, wallet); break;
      }
    }
    return true;
  }
}
