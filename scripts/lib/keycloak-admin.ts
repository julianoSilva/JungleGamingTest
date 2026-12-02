export function localKeycloakUrl(value: string): string {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]', 'keycloak'].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('Keycloak provisioning requires a local base URL');
  return url.origin;
}

/** Local provisioning only. Never include response bodies, credentials or tokens in errors. */
export class KeycloakAdmin {
  private token = ''; private expiresAt = 0;
  readonly base: string;
  constructor(base: string, private readonly username: string, private readonly password: string) { this.base = localKeycloakUrl(base); }
  async request<T = unknown>(path: string, method = 'GET', body?: unknown, allowMissing = false): Promise<T> {
    if (Date.now() >= this.expiresAt) {
      const response = await fetch(`${this.base}/realms/master/protocol/openid-connect/token`, { method: 'POST',
        body: new URLSearchParams({ grant_type: 'password', client_id: 'admin-cli', username: this.username, password: this.password }), signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw new Error(`Keycloak administrator authentication failed (${response.status})`);
      const result = await response.json() as { access_token: string; expires_in: number };
      if (!result.access_token || !Number.isFinite(result.expires_in)) throw new Error('Invalid administrator authentication response');
      this.token = result.access_token; this.expiresAt = Date.now() + Math.max(1, result.expires_in - 10) * 1000;
    }
    const response = await fetch(`${this.base}/admin/realms/${path}`, { method,
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10000) });
    if (allowMissing && response.status === 404) return undefined as T;
    if (!response.ok) throw new Error(`Keycloak configuration operation failed (${method}, HTTP ${response.status})`);
    return response.status === 204 || response.status === 201 ? undefined as T : await response.json() as T;
  }
}
