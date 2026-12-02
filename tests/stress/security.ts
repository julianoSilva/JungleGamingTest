import assert from 'node:assert/strict';
import type { StressContext } from './context';

async function counts(c: StressContext) {
  return Promise.all((['wallets','wager_transactions','wallet_ledger_entries','inbox_messages','outbox_messages'] as const).map(table => c.count(table)));
}
export const security: Record<number, (c: StressContext) => Promise<unknown>> = {
  37: async c => {
    const wallet = await c.open(); const body = c.wager(wallet);
    const provider = await c.identity.authorization({ providerId: 'stress' });
    const parts = provider.slice(7).split('.'); parts[2] = `${parts[2]![0] === 'a' ? 'b' : 'a'}${parts[2]!.slice(1)}`;
    const cases = [
      { path: '/wagering/transactions', body, token: '', status: 401 },
      { path: '/wagering/transactions', body, token: `Bearer ${parts.join('.')}`, status: 401 },
      { path: '/wallets', body: {}, token: await c.identity.authorization('viewer'), status: 403 },
      { path: '/wallets', body: {}, token: provider, status: 403 },
      { path: '/wagering/transactions', body, token: await c.identity.authorization('monitor'), status: 403 },
      { path: '/wagering/transactions', body, token: await c.identity.authorization(), status: 403 },
    ];
    const before = await counts(c); const beforeWallet = await c.snapshot(wallet);
    const requests = Math.min(c.options.operations, 120);
    await c.work(requests, async i => { const item = cases[i % cases.length]!;
      const result = await c.request(item.path, item.body, { Authorization: item.token, 'Idempotency-Key': c.id('denied') });
      assert.equal(result.status,item.status); });
    assert.deepEqual(await counts(c),before); assert.deepEqual(await c.snapshot(wallet),beforeWallet);
    return { deniedRequests: requests, financialInboxOutboxUnchanged: true, realTokenPermissions: true };
  },
  38: async c => {
    const wallet = await c.open(); const body = c.wager(wallet,'BET','1.00'); const saved = await c.submit(body);
    const foreign = await c.identity.authorization({ providerId: 'other-provider' });
    const owner = await c.identity.authorization({ providerId: 'stress' });
    const before = await c.snapshot(wallet); const beforeCounts = await counts(c);
    await c.work(Math.min(c.options.operations,60),async i => {
      const choice = i % 3;
      const response = choice === 0 ? await c.request(`/wagering/transactions/${saved.transactionId}`,undefined,{Authorization:foreign}) :
        choice === 1 ? await c.request(`/providers/stress/wagering/transactions/${body.externalTransactionId}`,undefined,{Authorization:foreign}) :
        await c.request('/wagering/transactions',{...body,providerId:'other-provider'},{Authorization:foreign,'Idempotency-Key':body.externalTransactionId});
      assert.equal(response.status,403);
    });
    await c.sql.query('DELETE FROM wagering.provider_wallet_access WHERE provider_id=$1 AND wallet_id=$2',['stress',wallet.id]);
    try {
      assert.equal((await c.request(`/wallets/${wallet.id}`,undefined,{Authorization:owner})).status,403);
      assert.equal((await c.request('/wagering/transactions',body,{Authorization:owner,'Idempotency-Key':body.externalTransactionId})).status,403);
      assert.equal((await c.request(`/wallets/${wallet.id}`,undefined,{Authorization:foreign})).status,200);
      assert.deepEqual(await c.snapshot(wallet),before); assert.deepEqual(await counts(c),beforeCounts);
    } finally { await c.sql.query('INSERT INTO wagering.provider_wallet_access(provider_id,wallet_id) VALUES($1,$2) ON CONFLICT DO NOTHING',['stress',wallet.id]); }
    return { crossProviderLookupAndReplayDenied: true, revocationImmediate: true, financialInboxOutboxUnchanged: true };
  },
  39: async c => {
    const wallet = await c.open(); const short = await c.identity.shortLivedProviderA();
    assert.equal((await c.request(`/wallets/${wallet.id}`,undefined,{Authorization:`Bearer ${short.token}`})).status,200);
    await Bun.sleep(Math.max(0,(short.expiresAt+6)*1000-Date.now()));
    const before = await counts(c); const state = await c.snapshot(wallet);
    await c.work(12,async () => assert.equal((await c.request('/wagering/transactions',c.wager(wallet),
      {Authorization:`Bearer ${short.token}`,'Idempotency-Key':c.id('expired')})).status,401));
    assert.deepEqual(await counts(c),before); assert.deepEqual(await c.snapshot(wallet),state);
    const acquisitions = c.identity.summary().tokenAcquisitions; c.identity.invalidateProvider('provider-a');
    const tokens = await Promise.all(Array.from({length:30},() => c.identity.authorization({providerId:'provider-a'})));
    assert.equal(new Set(tokens).size,1); assert.equal(c.identity.summary().tokenAcquisitions-acquisitions,1);
    assert.equal((await c.request(`/wallets/${wallet.id}`,undefined,{Authorization:tokens[0]!})).status,200);
    return { actualExpiredTokenRejected: true, renewedTokenAccepted: true, concurrentRenewalsCoalesced: true, noDeniedEffects: true };
  },
};
