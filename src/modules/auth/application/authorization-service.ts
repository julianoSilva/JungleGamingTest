import { ApplicationError } from '../../../shared/application/application-error';
import type { AuthenticatedPrincipal, Permission } from './principal';

export interface TransactionAccess { providerId: string; walletId: string }
export interface AuthorizationStore {
  walletGrant(provider: string, wallet: string): Promise<boolean>;
  transaction(id: string): Promise<TransactionAccess | null>;
  externalTransaction(provider: string, external: string): Promise<TransactionAccess | null>;
}
export function accessDenied(): never { throw new ApplicationError('ACCESS_DENIED', 'Access denied'); }
export class AuthorizationService {
  constructor(private readonly store: AuthorizationStore) {}
  permission(principal: AuthenticatedPrincipal, permission: Permission, callers: readonly AuthenticatedPrincipal['callerType'][]) {
    if (!principal || !callers.includes(principal.callerType) || !principal.permissions.includes(permission)) accessDenied();
  }
  async wallet(principal: AuthenticatedPrincipal, wallet: string) {
    if (principal.callerType === 'operator') return;
    if (principal.callerType !== 'provider' || !principal.providerId || !await this.store.walletGrant(principal.providerId, wallet)) accessDenied();
  }
  provider(principal: AuthenticatedPrincipal, provider: string) {
    if (principal.callerType !== 'operator' && (principal.callerType !== 'provider' || principal.providerId !== provider)) accessDenied();
  }
  async storedTransaction(principal: AuthenticatedPrincipal, resource: TransactionAccess) {
    this.provider(principal, resource.providerId); await this.wallet(principal, resource.walletId);
  }
  async transaction(principal: AuthenticatedPrincipal, id: string) {
    if (principal.callerType === 'operator') return;
    const resource = await this.store.transaction(id); if (!resource) accessDenied();
    await this.storedTransaction(principal, resource);
  }
  async externalTransaction(principal: AuthenticatedPrincipal, provider: string, external: string) {
    this.provider(principal, provider);
    if (principal.callerType === 'operator') return;
    const resource = await this.store.externalTransaction(provider, external);
    if (resource) await this.storedTransaction(principal, resource);
    // An absent transaction within the caller's own namespace keeps the reader's 404.
  }
}
