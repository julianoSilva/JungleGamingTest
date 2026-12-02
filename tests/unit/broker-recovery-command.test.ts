import { expect, test } from 'bun:test';
import { recoveryArguments, validateRecoveryEnvelope, validateRecoveryTargets } from '../../scripts/lib/broker-recovery';

test('broker recovery is preview-first and requires explicit apply/resume flags', () => {
  expect(recoveryArguments([])).toEqual({ apply:false,resume:false,help:false });
  expect(recoveryArguments(['--apply','--resume'])).toEqual({ apply:true,resume:true,help:false });
  for (const args of [['--resume'],['--apply','--apply'],['--purge'],['--help','--apply']]) expect(() => recoveryArguments(args)).toThrow();
});
test.each([
  ['postgresql://user:secret@remote.example/wagering','http://localhost:4566'],
  ['postgresql://user:secret@localhost/production','http://localhost:4566'],
  ['postgresql://user:secret@localhost/wagering?host=remote.example','http://localhost:4566'],
  ['postgresql://user:secret@localhost/wagering','https://sqs.us-east-1.amazonaws.com'],
  ['postgresql://user:secret@localhost/wagering','http://user:secret@localhost:4566'],
  ['postgresql://user:secret@localhost/wagering',undefined],
])('recovery rejects unsafe targets before connections %#', (db,endpoint) => {
  expect(() => validateRecoveryTargets(db!,endpoint)).toThrow('LOCAL_RECOVERY_TARGETS_REQUIRED');
});
test('local recovery accepts only the application or generated test database', () => {
  expect(() => validateRecoveryTargets('postgresql://u:p@postgres/wagering','http://localstack:4566')).not.toThrow();
  expect(() => validateRecoveryTargets(`postgresql://u:p@localhost/wager_test_${'a'.repeat(32)}`,'http://127.0.0.1:4566')).not.toThrow();
});
test('recovery rejects changed stored envelope identity or unsupported version', () => {
  const row = { id:'event',aggregate_id:'wallet',event_type:'WalletBalanceChanged',payload:{eventId:'event',aggregateId:'wallet',
    eventType:'WalletBalanceChanged',version:1,correlationId:'correlation',occurredAt:'2026-12-02T00:00:00.000Z',data:{}} };
  expect(() => validateRecoveryEnvelope(row)).not.toThrow();
  for (const change of [{eventId:'different'},{aggregateId:'different'},{eventType:'Unknown'},{version:2},{occurredAt:'bad'},{data:null}])
    expect(() => validateRecoveryEnvelope({...row,payload:{...row.payload,...change}})).toThrow('INVALID_STORED_ENVELOPE');
});
