import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { localKeycloakUrl } from './keycloak-admin';

export async function exchangeToken(base: string, parameters: Record<string, string>) {
  const response = await fetch(`${localKeycloakUrl(base)}/realms/wagering/protocol/openid-connect/token`, {
    method: 'POST', body: new URLSearchParams(parameters), signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error(`Keycloak token acquisition failed (HTTP ${response.status})`);
  const result = await response.json() as { access_token: string; expires_in: number; token_type: string; id_token?: string; refresh_token?: string };
  if (!result.access_token || result.token_type.toLowerCase() !== 'bearer') throw new Error('Invalid token response');
  return result;
}
export function operatorAuthorization(base: string, redirectUri: string) {
  const verifier = randomBytes(32).toString('base64url'); const state = randomBytes(32).toString('base64url');
  const url = new URL(`${localKeycloakUrl(base)}/realms/wagering/protocol/openid-connect/auth`);
  url.search = new URLSearchParams({ client_id: 'wagering-operator', response_type: 'code', scope: 'openid', redirect_uri: redirectUri,
    state, nonce: randomBytes(32).toString('base64url'), code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url') }).toString();
  let consumed = false;
  return { url, async complete(code: string, returnedState: string) {
    if (consumed || returnedState.length !== state.length || !timingSafeEqual(Buffer.from(returnedState), Buffer.from(state))) throw new Error('Invalid authorization callback state');
    consumed = true;
    return exchangeToken(base, { grant_type: 'authorization_code', client_id: 'wagering-operator', code, redirect_uri: redirectUri, code_verifier: verifier });
  } };
}
