import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { DeleteMessageCommand, ReceiveMessageCommand, SendMessageCommand } from '@aws-sdk/client-sqs';
import type { MikroORM } from '@mikro-orm/postgresql';
import { createRecoveryFixture } from './recovery-fixture';
import { createOrm } from '../../src/shared/infrastructure/persistence/orm';
import { WalletService } from '../../src/modules/wallets/application/wallet-service';
import { PostgresWalletStore } from '../../src/modules/wallets/infrastructure/postgres-wallet-store';
import { OutboxPublisher } from '../../src/modules/wagering/infrastructure/outbox-publisher';
import { loadEnvironment } from '../../src/config/environment';
import { recoverPublishedEvents } from '../../scripts/lib/broker-recovery';

describe.skipIf(!process.env.TEST_DATABASE_URL || !process.env.TEST_SQS_ENDPOINT)('Controlled local broker recovery', () => {
  let fixture: Awaited<ReturnType<typeof createRecoveryFixture>>; let orm: MikroORM;
  beforeEach(async () => { fixture=await createRecoveryFixture(); orm=await createOrm(fixture.url);
    await new WalletService(new PostgresWalletStore(orm)).create(crypto.randomUUID(),{amount:'100.00',currency:'BRL'});
    const publisher=new OutboxPublisher(orm,fixture.sqs,fixture.eventsUrl);
    while(await publisher.pollOnce()!=='idle') {};
  },30000);
  afterEach(async () => { try { await orm?.close(true); } finally { await fixture?.dispose(); } });
  const environment=()=>loadEnvironment({DATABASE_URL:fixture.url,SQS_ENDPOINT:fixture.endpoint,AWS_REGION:'us-east-1',
    SQS_INPUT_QUEUE_NAME:fixture.inputUrl.split('/').at(-1)!,SQS_DLQ_NAME:fixture.dlqUrl.split('/').at(-1)!,SQS_EVENTS_QUEUE_NAME:fixture.eventsUrl.split('/').at(-1)!});
  const source=async()=>(await fixture.client.query('SELECT * FROM wagering.outbox_messages ORDER BY id')).rows;
  async function emptyEvents() {
    const result=await fixture.sqs.send(new ReceiveMessageCommand({QueueUrl:fixture.eventsUrl,MaxNumberOfMessages:10,WaitTimeSeconds:1}));
    for(const m of result.Messages??[])await fixture.sqs.send(new DeleteMessageCommand({QueueUrl:fixture.eventsUrl,ReceiptHandle:m.ReceiptHandle!}));
  }
  test('preview sends nothing; apply requires an empty destination and never rewrites publication state',async()=>{
    const before=await source(); const preview=await recoverPublishedEvents(environment(),{apply:false,resume:false});
    expect(preview.publishedEventsSelected).toBe(2); expect(preview.confirmedSendResponses).toBe(0);
    await expect(recoverPublishedEvents(environment(),{apply:true,resume:false})).rejects.toMatchObject({code:'EVENT_QUEUE_NOT_EMPTY_USE_EXPLICIT_RESUME'});
    await emptyEvents();
    const applied=await recoverPublishedEvents(environment(),{apply:true,resume:false}); expect(applied.confirmedSendResponses).toBe(2);
    expect(await source()).toEqual(before);
    const events=await fixture.sqs.send(new ReceiveMessageCommand({QueueUrl:fixture.eventsUrl,MaxNumberOfMessages:10,WaitTimeSeconds:1}));
    // Native FIFO dedup may suppress a same-broker replay: confirmation is not a new delivery guarantee.
    for(const m of events.Messages??[])expect(before.some(row=>row.id===JSON.parse(m.Body!).eventId)).toBe(true);
  });
  test('malformed source beyond the first batch is rejected before any recovery send',async()=>{
    await emptyEvents();
    await fixture.client.query(`WITH ids AS MATERIALIZED (SELECT gen_random_uuid() AS id FROM generate_series(1,101)),
      template AS (SELECT * FROM wagering.outbox_messages LIMIT 1)
      INSERT INTO wagering.outbox_messages(id,aggregate_id,event_type,payload,occurred_at,published_at)
      SELECT ids.id,t.aggregate_id,t.event_type,jsonb_set(t.payload,'{eventId}',to_jsonb(ids.id::text)),
        t.occurred_at+interval '1 day',t.published_at FROM ids CROSS JOIN template t`);
    expect((await recoverPublishedEvents(environment(),{apply:false,resume:false})).publishedEventsSelected).toBe(103);
    await fixture.client.query("UPDATE wagering.outbox_messages SET payload=jsonb_set(payload,'{eventId}','\"wrong\"'::jsonb) WHERE id=(SELECT id FROM wagering.outbox_messages ORDER BY occurred_at DESC,id DESC LIMIT 1)");
    await expect(recoverPublishedEvents(environment(),{apply:true,resume:false})).rejects.toMatchObject({code:'INVALID_STORED_ENVELOPE',confirmed:0});
  });
  test('queued intake prevents apply',async()=>{
    await emptyEvents();
    await fixture.sqs.send(new SendMessageCommand({QueueUrl:fixture.inputUrl,MessageBody:'not accepted',MessageGroupId:'group',MessageDeduplicationId:crypto.randomUUID()}));
    await expect(recoverPublishedEvents(environment(),{apply:true,resume:false})).rejects.toMatchObject({code:'QUIESCE_PRODUCERS_AND_WORKERS'});
  });
  test('an active unpublished claim prevents apply',async()=>{
    await emptyEvents();
    await new WalletService(new PostgresWalletStore(orm)).create(crypto.randomUUID(),{amount:'1.00',currency:'BRL'});
    await fixture.client.query("UPDATE wagering.outbox_messages SET lease_token=$1,leased_until=clock_timestamp()+interval '1 minute' WHERE published_at IS NULL",[crypto.randomUUID()]);
    await expect(recoverPublishedEvents(environment(),{apply:true,resume:false})).rejects.toMatchObject({code:'QUIESCE_PRODUCERS_AND_WORKERS'});
  });
  test('explicit resume permits duplicate replay to a partially populated events queue',async()=>{
    const before=await source();
    const result=await recoverPublishedEvents(environment(),{apply:true,resume:true});
    expect(result.confirmedSendResponses).toBe(2); expect(result.duplicateDeliveryPossible).toBe(true);
    expect(await source()).toEqual(before);
  });
  test('an interrupted send reports confirmed progress and the uncertain event without changing source',async()=>{
    const before=await source(); let sends=0; const accepted:string[]=[];
    const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request){
      const target=request.headers.get('x-amz-target')??'';
      const body=await request.json() as Record<string,string>;
      const response=(value:unknown,status=200)=>Response.json(value,{status,headers:{'content-type':'application/x-amz-json-1.0'}});
      if(target.endsWith('.GetQueueUrl'))return response({QueueUrl:`${new URL(request.url).origin}/${body.QueueName}`});
      if(target.endsWith('.GetQueueAttributes'))return response({Attributes:{FifoQueue:'true',ApproximateNumberOfMessages:'0',ApproximateNumberOfMessagesNotVisible:'0',ApproximateNumberOfMessagesDelayed:'0'}});
      if(target.endsWith('.SendMessage')) {
        accepted.push(JSON.parse(body.MessageBody!).eventId); sends++;
        // Simulate acceptance followed by failure to return a usable confirmation.
        if(sends===2)return response({__type:'InternalError',message:'Injected uncertain response'},500);
        return response({MessageId:crypto.randomUUID(),MD5OfMessageBody:createHash('md5').update(body.MessageBody!).digest('hex')});
      }
      return response({__type:'InvalidAction'},400);
    }});
    try {
      const env={...environment(),sqsEndpoint:`http://127.0.0.1:${server.port}`};
      await expect(recoverPublishedEvents(env,{apply:true,resume:false})).rejects.toMatchObject({code:'RECOVERY_INTERRUPTED',confirmed:1,uncertainEventId:expect.any(String)});
      expect(accepted).toHaveLength(2); expect(await source()).toEqual(before);
      expect((await recoverPublishedEvents(env,{apply:true,resume:true})).confirmedSendResponses).toBe(2);
      expect(new Set(accepted).size).toBe(2); expect(accepted).toHaveLength(4);
      expect(await source()).toEqual(before);
    } finally { await server.stop(true); }
  });
});

