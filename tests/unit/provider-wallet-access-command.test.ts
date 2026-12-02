import { expect, test } from 'bun:test';
import { updateProviderWalletAccess } from '../../scripts/lib/provider-wallet-access';

test.each(['postgresql://user:secret@remote.invalid/wagering', 'file:///wagering',
  'postgresql://user:secret@127.0.0.1/wagering?host=remote.invalid', 'postgresql://user:secret@127.0.0.1/keycloak'])('wallet administration refuses unsafe target %s before connecting', async url => {
  await expect(updateProviderWalletAccess(url, ['provider-a'], 'grant', 'provider-a', crypto.randomUUID())).rejects.toThrow('Expected a local application database');
});
test('wallet administration validates action and configured provider before opening a database connection', async () => {
  const url = 'postgresql://user:secret@127.0.0.1:1/wagering'; const id = crypto.randomUUID();
  await expect(updateProviderWalletAccess(url, ['provider-a'], 'drop', 'provider-a', id)).rejects.toThrow('Expected grant or revoke');
  await expect(updateProviderWalletAccess(url, ['provider-a'], 'grant', 'unknown', id)).rejects.toThrow('Provider is not configured');
  await expect(updateProviderWalletAccess(url, ['provider-a'], 'grant', '__internal__', id)).rejects.toThrow('Provider is not configured');
});
