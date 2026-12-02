import { strict as assert } from 'node:assert';
import { mkdir } from 'node:fs/promises';
import { CreateQueueCommand, ReceiveMessageCommand, DeleteMessageCommand, SendMessageCommand, SQSClient, type CreateQueueCommandOutput } from '@aws-sdk/client-sqs';
import { IsolatedDockerProject } from './lib/isolated-docker-project';
import { createTestDatabase } from '../tests/integration/test-database';
import { createOrm } from '../src/shared/infrastructure/persistence/orm';
import { WalletService } from '../src/modules/wallets/application/wallet-service';
import { PostgresWalletStore } from '../src/modules/wallets/infrastructure/postgres-wallet-store';
import { OutboxPublisher } from '../src/modules/wagering/infrastructure/outbox-publisher';
import { loadEnvironment } from '../src/config/environment';
import { recoverPublishedEvents } from './lib/broker-recovery';

if(process.argv.length>2) throw new Error('No arguments: broker replacement is restricted to a generated disposable project');
const docker=new IsolatedDockerProject('acceptance',new URL('../tests/system/compose.yaml',import.meta.url));
const directory=new URL('../.broker-recovery/',import.meta.url); await mkdir(directory,{recursive:true});
const report:Record<string,unknown>={project:docker.name,startedAt:new Date().toISOString()};
let database:Awaited<ReturnType<typeof createTestDatabase>>|undefined;
let orm:Awaited<ReturnType<typeof createOrm>>|undefined; let sqs:SQSClient|undefined;
const names=['recovery-input.fifo','recovery-dlq.fifo','recovery-events.fifo'];
try {
  await docker.compose(['up','-d','--wait','--wait-timeout','180','postgres','localstack']);
  const pgPort=new URL(await docker.endpoint((await docker.ids('postgres'))[0]!,5432)).port;
  const previous=process.env.TEST_DATABASE_URL;
  try { process.env.TEST_DATABASE_URL=`postgresql://wagering:wagering@127.0.0.1:${pgPort}/wagering`; database=await createTestDatabase(); }
  finally { if(previous===undefined) delete process.env.TEST_DATABASE_URL; else process.env.TEST_DATABASE_URL=previous; }
  const db=database; orm=await createOrm(db.url);
  async function provision() {
    const endpoint=await docker.endpoint((await docker.ids('localstack'))[0]!,4566);
    sqs?.destroy(); sqs=new SQSClient({endpoint,region:'us-east-1',credentials:{accessKeyId:'test',secretAccessKey:'test'},maxAttempts:1});
    const urls:string[]=[];
    for(const QueueName of names) { const result:CreateQueueCommandOutput=await sqs.send(new CreateQueueCommand({QueueName,Attributes:{FifoQueue:'true'}})); assert.ok(result.QueueUrl); urls.push(result.QueueUrl); }
    return {endpoint,urls};
  }
  let broker=await provision();
  await new WalletService(new PostgresWalletStore(orm)).create(crypto.randomUUID(),{amount:'100.00',currency:'BRL'});
  const publish=async()=> { const publisher=new OutboxPublisher(orm!,sqs!,broker.urls[2]!); for(let i=0;i<20;i++) {const result=await publisher.pollOnce(); if(result==='idle')return; assert.equal(result,'published');} throw new Error('Publisher failed to drain'); };
  await publish();
  await db.client.query('CREATE TABLE public.recovery_effects (event_id uuid PRIMARY KEY, payload jsonb NOT NULL)');
  const drain=async()=> {
    let received=0;
    for(let i=0;i<20;i++) {
      const result=await sqs!.send(new ReceiveMessageCommand({QueueUrl:broker.urls[2],MaxNumberOfMessages:10,WaitTimeSeconds:1}));
      if(!result.Messages?.length)return received;
      for(const m of result.Messages) { const payload=JSON.parse(m.Body!);
        await db.client.query('INSERT INTO public.recovery_effects VALUES ($1,$2) ON CONFLICT DO NOTHING',[payload.eventId,payload]);
        await sqs!.send(new DeleteMessageCommand({QueueUrl:broker.urls[2],ReceiptHandle:m.ReceiptHandle})); received++;
      }
    } throw new Error('Recovery queue did not drain');
  };
  assert.equal(await drain(),2);
  // Consumer's durable deduplication table survives independently of the broker.
  await new WalletService(new PostgresWalletStore(orm)).create(crypto.randomUUID(),{amount:'25.00',currency:'BRL'});
  await publish(); // These two accepted publications remain in the broker when it is destroyed.
  await new WalletService(new PostgresWalletStore(orm)).create(crypto.randomUUID(),{amount:'5.00',currency:'BRL'}); // two pending
  for(const index of [0,1]) await sqs!.send(new SendMessageCommand({QueueUrl:broker.urls[index],MessageBody:'unarchived, never committed',MessageGroupId:'lost',MessageDeduplicationId:crypto.randomUUID()}));
  const snapshot=async()=> (await db.client.query(`SELECT jsonb_build_object(
    'wallets',(SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM wagering.wallets t),
    'transactions',(SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM wagering.wager_transactions t),
    'ledger',(SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM wagering.wallet_ledger_entries t),
    'inbox',(SELECT jsonb_agg(to_jsonb(t) ORDER BY message_id) FROM wagering.inbox_messages t),
    'outbox',(SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM wagering.outbox_messages t)) AS state`)).rows[0].state;
  const before=await snapshot();
  // Destructive operation is scoped by IsolatedDockerProject to the generated test project only.
  await docker.compose(['up','-d','--no-deps','--force-recreate','--wait','--wait-timeout','180','localstack']);
  broker=await provision();
  for(const index of [0,1]) assert.equal((await sqs!.send(new ReceiveMessageCommand({QueueUrl:broker.urls[index],WaitTimeSeconds:1}))).Messages?.length??0,0);
  const environment=loadEnvironment({DATABASE_URL:db.url,SQS_ENDPOINT:broker.endpoint,AWS_REGION:'us-east-1',SQS_INPUT_QUEUE_NAME:names[0],SQS_DLQ_NAME:names[1],SQS_EVENTS_QUEUE_NAME:names[2]});
  const child=Bun.spawn([process.execPath,'scripts/recover-broker.ts'],{env:{...process.env,DATABASE_URL:db.url,SQS_ENDPOINT:broker.endpoint,AWS_REGION:'us-east-1',SQS_INPUT_QUEUE_NAME:names[0],SQS_DLQ_NAME:names[1],SQS_EVENTS_QUEUE_NAME:names[2]},stdout:'pipe',stderr:'pipe'});
  const [output,errors,exitCode]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
  assert.equal(exitCode,0,errors); const preview=JSON.parse(output);
  assert.equal(preview.publishedEventsSelected,4); assert.equal(preview.pendingForNormalPublisher,2); assert.equal(preview.confirmedSendResponses,0);
  const applied=await recoverPublishedEvents(environment,{apply:true,resume:false}); assert.equal(applied.confirmedSendResponses,4);
  assert.deepEqual(await snapshot(),before); assert.equal(await drain(),4);
  const effects=await db.client.query('SELECT count(*)::int AS count FROM public.recovery_effects'); assert.equal(effects.rows[0].count,4);
  assert.equal((await db.client.query(`SELECT count(*)::int AS count FROM public.recovery_effects e JOIN wagering.outbox_messages o ON o.id=e.event_id WHERE e.payload=o.payload`)).rows[0].count,4);
  await publish(); assert.equal(await drain(),2);
  assert.equal((await db.client.query('SELECT count(*)::int AS count FROM public.recovery_effects')).rows[0].count,6);
  report.status='passed'; report.checks={publishedReplayed:4,pendingPublishedNormally:2,uniqueConsumerEffects:6,sourceUnchanged:true,originalEnvelopesPreserved:true,lostIntakeAndDlqNotRestored:true};
  console.log('Broker replacement recovery passed: 4 retained events replayed, 2 pending published, 6 unique durable effects.');
} catch(error) { report.status='failed'; report.error=error instanceof Error?error.message:'Recovery acceptance failed'; console.error(report.error); process.exitCode=1; }
finally {
  try { sqs?.destroy(); try { await orm?.close(true); } finally { await database?.dispose(); } }
  finally { try { await docker.cleanup(); report.cleanedUp=true; }
  finally { report.finishedAt=new Date().toISOString(); await Bun.write(new URL(`${docker.name}.json`,directory),JSON.stringify(report,null,2)+'\n'); }
  }
}
