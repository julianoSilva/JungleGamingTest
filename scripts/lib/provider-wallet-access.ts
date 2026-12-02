import { Client } from 'pg';
import { uuidParameter, transactionParameter } from '../../src/shared/interfaces/http-input';

export async function updateProviderWalletAccess(databaseUrl: string, providers: readonly string[], action: string, providerId: string, walletId: string) {
  const target = new URL(databaseUrl);
  if (!['postgres:', 'postgresql:'].includes(target.protocol) || target.search || target.hash || !['localhost', '127.0.0.1', '[::1]', 'postgres'].includes(target.hostname) ||
    !/^\/(wagering|wager_test_[a-f0-9]{32})$/.test(target.pathname)) throw new Error('Expected a local application database');
  if (!['grant', 'revoke'].includes(action)) throw new Error('Expected grant or revoke');
  const provider = transactionParameter(providerId, 'providerId', true); const wallet = uuidParameter(walletId, 'walletId');
  if (provider === '__internal__' || !providers.includes(provider)) throw new Error('Provider is not configured');
  const db = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 5000, query_timeout: 2000, statement_timeout: 2000 });
  try {
    await db.connect(); await db.query('BEGIN');
    try {
      if (!(await db.query('SELECT id FROM wagering.wallets WHERE id=$1 FOR KEY SHARE', [wallet])).rowCount) throw new Error('Wallet not found');
      const result = action === 'grant' ? await db.query('INSERT INTO wagering.provider_wallet_access(provider_id,wallet_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [provider, wallet]) :
        await db.query('DELETE FROM wagering.provider_wallet_access WHERE provider_id=$1 AND wallet_id=$2', [provider, wallet]);
      await db.query('COMMIT'); return { action, providerId: provider, walletId: wallet, changed: result.rowCount === 1 };
    } catch (error) { await db.query('ROLLBACK').catch(() => {}); throw error; }
  } finally { await db.end(); }
}
