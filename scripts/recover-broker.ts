import { loadEnvironment } from '../src/config/environment';
import { BrokerRecoveryError, recoverPublishedEvents, recoveryArguments } from './lib/broker-recovery';
try {
  const options = recoveryArguments(process.argv.slice(2));
  if (options.help) console.log('broker:recover [--apply [--resume]]: local-only preview by default. Quiesce producers/workers/consumers first. Replays retained published outbox envelopes with stable IDs; never restores lost intake/DLQ or edits financial/outbox records. Resume may duplicate deliveries.');
  else console.log(JSON.stringify(await recoverPublishedEvents(loadEnvironment(), options), null, 2));
} catch (error) {
  const failure = error instanceof BrokerRecoveryError ? error : new BrokerRecoveryError('RECOVERY_CONFIGURATION_FAILED');
  console.error(JSON.stringify({ status: 'failed', code: failure.code, confirmedSendResponses: failure.confirmed,
    ...(failure.uncertainEventId ? { uncertainEventId: failure.uncertainEventId, brokerMayHaveAcceptedIt: true } : {}) }));
  process.exitCode = 1;
}
