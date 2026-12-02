import { loadAuthEnvironment } from '../src/modules/auth/auth-environment';
import { loadEnvironment } from '../src/config/environment';
import { updateProviderWalletAccess } from './lib/provider-wallet-access';

try {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') console.log('Use auth:wallet grant|revoke <configured-provider-id> <wallet-uuid>. Local trusted database administration only; no public grant-management endpoint.');
  else {
    if (args.length !== 3) throw new Error('Expected action, provider and wallet');
    console.log(JSON.stringify(await updateProviderWalletAccess(loadEnvironment().databaseUrl, Object.values(loadAuthEnvironment().providers), args[0]!, args[1]!, args[2]!)));
  }
} catch { console.error('Wallet access update failed. Check the action, configured provider, existing wallet and local database settings.'); process.exitCode = 1; }
