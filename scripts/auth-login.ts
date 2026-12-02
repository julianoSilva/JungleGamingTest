import { credentialsFromEnvironment, validateCredentials } from '../infra/keycloak/realm';
import { operatorAuthorization } from './lib/keycloak-token';

if (process.argv.length > 2) {
  if (process.argv.length !== 3 || process.argv[2] !== '--help') { console.error('Use auth:login with no arguments'); process.exit(1); }
  console.log('Starts a local PKCE callback listener; open the printed login URL. Prints a sensitive token response to stdout on completion.'); process.exit(0);
}
let server: ReturnType<typeof Bun.serve> | undefined; let timer: ReturnType<typeof setTimeout> | undefined;
try {
  const c = credentialsFromEnvironment(); validateCredentials(c); const redirect = new URL(c.redirectUri);
  const flow = operatorAuthorization(process.env.KEYCLOAK_PUBLIC_URL ?? 'http://localhost:8080', c.redirectUri);
  let done!: (callback: URL) => void; const callback = new Promise<URL>((resolve, reject) => {
    done = resolve; timer = setTimeout(() => reject(new Error('Login timeout')), 180000);
  });
  let received = false;
  server = Bun.serve({ hostname: redirect.hostname.replace(/^\[|\]$/g, ''), port: Number(redirect.port || 80), fetch(request) {
    const url = new URL(request.url);
    if (request.method !== 'GET' || url.pathname !== '/callback') return new Response('Not found', { status: 404 });
    if (received || url.searchParams.get('state') !== flow.url.searchParams.get('state')) return new Response('Invalid login callback', { status: 400 });
    received = true; done(url); return new Response('Login callback received. Return to your terminal.', { headers: { 'Cache-Control': 'no-store' } });
  } });
  console.error(`Open this local login URL within three minutes:\n${flow.url}`);
  const result = await callback;
  if (result.searchParams.has('error') || !result.searchParams.get('code')) throw new Error('Login denied');
  console.log(JSON.stringify(await flow.complete(result.searchParams.get('code')!, result.searchParams.get('state')!)));
} catch { console.error('Operator login failed or timed out. No token was saved.'); process.exitCode = 1; }
finally { clearTimeout(timer); server?.stop(true); }
