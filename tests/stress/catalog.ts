export const scenarios = [
  'Concurrent funded wallet creation', 'Duplicate wallet creation races', 'Zero-funded wallets and reads',
  'Exact repeated cent movements', 'Maximum balance and overflow', 'Invalid traffic alongside valid operations',
  'Duplicate HTTP storm', 'Concurrent HTTP/SQS identity sharing', 'Divergent payload/key contention',
  'External identity under different keys', 'Competing insufficient funds', 'Hot-wallet isolation',
  'Seeded mixed financial model', 'LOSS batch without movement', 'Concurrent refunds',
  'Rollback of BET/WIN/REFUND', 'Mismatched reference identities', 'Reversal competes with spending',
  'Out-of-order refund and rollback batches', 'Missing references do not block available work', 'Reference expiry',
  'Duplicate and reordered queued deliveries', 'Malformed queue traffic and valid groups', 'Processing retries, recovery and DLQ exhaustion',
  'Consumer death before commit', 'Consumer death after commit before ACK', 'Concurrent outbox backlog drain',
  'Publisher death before/after send', 'Database outage and recovery', 'Broker outage and backlog recovery',
  'Live ledger pagination', 'Historical lookups under concurrent writes', 'Concurrent reconciliation',
  'Health, metrics, discrepancy and log diagnostics', 'Repeated graceful fleet restart', 'Sustained mixed traffic, bursts and faults',
  'Concurrent authentication and permission denials without financial effects',
  'Cross-provider lookup/replay isolation and wallet grant revocation',
  'Real token expiry and concurrent credential renewal',
] as const;
export const scenarioId = (index: number) => `ST-${String(index + 1).padStart(2, '0')}`;
export const quickScenarios = Array.from({ length: scenarios.length }, (_, i) => i + 1).filter(i => ![24, 25, 26, 28, 29, 30, 36].includes(i));
