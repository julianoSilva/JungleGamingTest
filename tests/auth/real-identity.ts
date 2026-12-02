import assert from 'node:assert/strict';
import { clients } from '../../infra/keycloak/realm';
import { KeycloakAdmin } from '../../scripts/lib/keycloak-admin';
import { provisionKeycloak } from '../../scripts/lib/provision-keycloak';
import { exchangeToken } from '../../scripts/lib/keycloak-token';
import type { IsolatedDockerProject } from '../../scripts/lib/isolated-docker-project';
import { operatorLogin } from './realm-flow';
import { fixtureProviderClients } from './provider-fixture';
import { shortLivedProviderToken } from './keycloak-security';

type Caller = 'operator' | 'viewer' | 'monitor' | { providerId: string };
/** Real identities owned by one disposable Docker project, never signed fixture tokens. */
export class RealIdentity {
  private readonly adminPassword = crypto.randomUUID();
  private readonly credentials = { providerA: crypto.randomUUID(), providerB: crypto.randomUUID(), monitor: crypto.randomUUID(),
    viewer: crypto.randomUUID(), manager: crypto.randomUUID(), redirectUri: 'http://127.0.0.1:8400/callback' };
  private readonly secrets = new Map(Object.keys(fixtureProviderClients).map(id => [id, crypto.randomUUID()]));
  private readonly cached = new Map<string, { token: string; renewAt: number }>();
  private readonly pending = new Map<string, Promise<string>>();
  private acquisitions = 0;
  keycloak = '';
  constructor(private readonly defaultProvider: 'runtime' | 'stress') {
    this.secrets.set('provider-a', this.credentials.providerA); this.secrets.set('provider-b', this.credentials.providerB);
  }
  environment() {
    return { KEYCLOAK_PUBLIC_URL: 'http://localhost:8080', KEYCLOAK_ADMIN_USERNAME: 'suite-admin',
      KEYCLOAK_ADMIN_PASSWORD: this.adminPassword, KEYCLOAK_DB_PASSWORD: crypto.randomUUID() };
  }
  async initialize(docker: IsolatedDockerProject) {
    await docker.compose(['up', '-d', '--wait', '--wait-timeout', '240', 'keycloak'], 300000);
    this.keycloak = await docker.endpoint((await docker.ids('keycloak'))[0]!, 8080);
    const admin = new KeycloakAdmin(this.keycloak, 'suite-admin', this.adminPassword);
    await provisionKeycloak(admin, this.credentials);
    const api = (await admin.request<{ id: string }[]>('wagering/clients?clientId=wagering-api'))[0]!;
    const providerRole = await admin.request<{ id: string; name: string }>(`wagering/clients/${api.id}/roles/provider`);
    const scopes = await admin.request<{ id: string; name: string }[]>('wagering/client-scopes');
    const template = clients(this.credentials).find(client => client.clientId === 'provider-a')!;
    for (const [id, secret] of this.secrets) {
      if (['provider-a', 'provider-b'].includes(id)) continue;
      await admin.request('wagering/clients', 'POST', { ...template, clientId: id, secret,
        protocolMappers: template.protocolMappers.map(mapper => mapper.name === 'provider_id' ?
          { ...mapper, config: { ...mapper.config, 'claim.value': id } } : mapper) });
      const client = (await admin.request<{ id: string }[]>(`wagering/clients?clientId=${id}`))[0]!;
      const user = await admin.request<{ id: string }>(`wagering/clients/${client.id}/service-account-user`);
      for (const scope of scopes.filter(scope => ['basic', 'roles'].includes(scope.name)))
        await admin.request(`wagering/clients/${client.id}/default-client-scopes/${scope.id}`, 'PUT');
      await admin.request(`wagering/clients/${client.id}/scope-mappings/clients/${api.id}`, 'POST', [providerRole]);
      await admin.request(`wagering/users/${user.id}/role-mappings/clients/${api.id}`, 'POST', [providerRole]);
    }
    await Promise.all([this.authorization(), this.authorization('viewer'), this.authorization('monitor'),
      ...Object.keys(fixtureProviderClients).map(providerId => this.authorization({ providerId }))]);
  }
  authorization(caller: Caller = 'operator'): Promise<string> {
    const provider = typeof caller === 'object' ? caller.providerId : undefined;
    const key = provider ?? String(caller); const cached = this.cached.get(key);
    if (cached && Date.now() < cached.renewAt) return Promise.resolve(cached.token);
    const pending = this.pending.get(key); if (pending) return pending;
    const task = (async () => {
      assert.ok(this.keycloak, 'Real Keycloak must be provisioned before authenticated requests');
      const result = !provider && caller !== 'monitor' ?
        await (await operatorLogin(this.keycloak, this.credentials.redirectUri, caller === 'viewer' ? 'operator-viewer' : 'operator-manager',
          caller === 'viewer' ? this.credentials.viewer : this.credentials.manager)).complete() :
        await exchangeToken(this.keycloak, { grant_type: 'client_credentials', client_id: provider ?? 'wagering-monitor',
          client_secret: provider ? this.secrets.get(provider)! : this.credentials.monitor });
      assert.ok(result.access_token && Number.isFinite(result.expires_in));
      this.acquisitions++;
      const token = `Bearer ${result.access_token}`;
      this.cached.set(key, { token, renewAt: Date.now() + Math.max(0, result.expires_in - 30) * 1000 }); return token;
    })().finally(() => this.pending.delete(key));
    this.pending.set(key, task); return task;
  }
  summary() { return { source: 'real-keycloak', tokenAcquisitions: this.acquisitions, providerClients: [...this.secrets.keys()] }; }
  invalidateProvider(providerId: string) { assert.ok(this.secrets.has(providerId)); this.cached.delete(providerId); }
  async shortLivedProviderA() {
    return shortLivedProviderToken(new KeycloakAdmin(this.keycloak, 'suite-admin', this.adminPassword), this.keycloak, this.credentials.providerA);
  }
  readonly fetch = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    new Headers(init?.headers).forEach((value,key) => headers.set(key,value));
    if (/^\/(wallets|wagering|providers)(\/|$)|^\/metrics$/.test(url.pathname) && !headers.has('Authorization')) {
      let caller: Caller = url.pathname === '/metrics' ? 'monitor' : 'operator';
      if (url.pathname === '/wagering/transactions' && init?.method?.toUpperCase() === 'POST') {
        let provider = this.defaultProvider as string;
        if (typeof init.body === 'string') { try { const value = JSON.parse(init.body).providerId;
          if (typeof value === 'string' && this.secrets.has(value)) provider = value; } catch {} }
        caller = { providerId: provider };
      }
      headers.set('Authorization', await this.authorization(caller));
    }
    return globalThis.fetch(input, { ...init, headers });
  };
}
