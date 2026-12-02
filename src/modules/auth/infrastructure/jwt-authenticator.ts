import { createRemoteJWKSet, customFetch, errors, jwtVerify, type RemoteJWKSetOptions } from 'jose';
import type { AuthEnvironment } from '../auth-environment';
import { permissions, type AuthenticatedPrincipal, type Permission } from '../application/principal';
import { ApplicationError } from '../../../shared/application/application-error';

export class AuthenticationFailure extends ApplicationError {
  constructor(unavailable = false) { super(unavailable ? 'AUTHENTICATION_UNAVAILABLE' : 'AUTHENTICATION_REQUIRED',
    unavailable ? 'Authentication is temporarily unavailable' : 'Valid bearer authentication is required'); }
}
export class JwtAuthenticator {
  private readonly keys;
  constructor(private readonly environment: AuthEnvironment,
    cacheOptions: Pick<RemoteJWKSetOptions, 'cacheMaxAge' | 'cooldownDuration' | 'timeoutDuration'> = {}) {
    let retryAfter = 0;
    this.keys = createRemoteJWKSet(new URL(environment.jwksUri), { cacheMaxAge: 300000, cooldownDuration: 5000, timeoutDuration: 2000,
      ...cacheOptions, [customFetch]: async (url, options) => {
        if (Date.now() < retryAfter) throw new AuthenticationFailure(true);
        try { const response = await fetch(url, options); if (response.status !== 200) { await response.body?.cancel(); throw new AuthenticationFailure(true); } return response; }
        catch { retryAfter = Date.now() + 1000; throw new AuthenticationFailure(true); }
      } });
  }
  async authenticate(token: string): Promise<AuthenticatedPrincipal> {
    if (!token || token.length > 16384) throw new AuthenticationFailure();
    try {
      const { payload } = await jwtVerify(token, this.keys, { issuer: this.environment.issuer, audience: this.environment.audience,
        algorithms: ['RS256'], typ: 'JWT', requiredClaims: ['sub', 'exp', 'iat', 'azp'], maxTokenAge: 300, clockTolerance: 5 });
      if (payload.typ !== 'Bearer' || typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 200 || typeof payload.azp !== 'string') throw new AuthenticationFailure();
      const provider = Object.hasOwn(this.environment.providers, payload.azp) ? this.environment.providers[payload.azp] : undefined;
      const caller = provider ? 'provider' : payload.azp === 'wagering-operator' ? 'operator' : payload.azp === 'wagering-monitor' ? 'monitor' : undefined;
      if (!caller || payload.caller_type !== caller || (provider ? payload.provider_id !== provider : payload.provider_id !== undefined)) throw new AuthenticationFailure();
      const access = payload.resource_access;
      if (access !== undefined && (!access || typeof access !== 'object' || Array.isArray(access))) throw new AuthenticationFailure();
      const application = (access as Record<string, unknown> | undefined)?.[this.environment.audience];
      if (application !== undefined && (!application || typeof application !== 'object' || Array.isArray(application))) throw new AuthenticationFailure();
      const roles = (application as { roles?: unknown } | undefined)?.roles ?? [];
      if (!Array.isArray(roles) || roles.length > 100 || roles.some(role => typeof role !== 'string')) throw new AuthenticationFailure();
      const granted = permissions.filter(permission => roles.includes(permission));
      const allowed: readonly Permission[] = caller === 'provider' ? ['transactions:submit', 'transactions:read', 'wallets:read'] :
        caller === 'monitor' ? ['metrics:read'] : ['transactions:read', 'wallets:read', 'wallets:ledger:read', 'wallets:create', 'wallets:reconcile'];
      if (granted.some(permission => !allowed.includes(permission))) throw new AuthenticationFailure();
      return Object.freeze({ issuer: this.environment.issuer, subject: payload.sub, clientId: payload.azp, callerType: caller,
        ...(provider ? { providerId: provider } : {}), permissions: Object.freeze(granted), expiresAt: payload.exp! });
    } catch (error) {
      if (error instanceof AuthenticationFailure) throw error;
      if (error instanceof errors.JOSEError && !['ERR_JOSE_GENERIC', 'ERR_JWKS_INVALID', 'ERR_JWK_INVALID', 'ERR_JWKS_MULTIPLE_MATCHING_KEYS', 'ERR_JWKS_TIMEOUT'].includes(error.code)) throw new AuthenticationFailure();
      throw new AuthenticationFailure(true);
    }
  }
}
