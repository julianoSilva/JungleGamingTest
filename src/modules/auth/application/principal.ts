export const permissions = ['transactions:submit', 'transactions:read', 'wallets:read', 'wallets:create', 'wallets:ledger:read', 'wallets:reconcile', 'metrics:read'] as const;
export type Permission = typeof permissions[number];
export interface AuthenticatedPrincipal {
  readonly issuer: string;
  readonly subject: string;
  readonly clientId: string;
  readonly callerType: 'provider' | 'operator' | 'monitor';
  readonly providerId?: string;
  readonly permissions: readonly Permission[];
  readonly expiresAt: number;
}
