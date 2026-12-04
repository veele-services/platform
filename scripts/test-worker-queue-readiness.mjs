import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import pg from 'pg';
import {workOrderTestDatabase,safeWorkOrderConnectionError} from './work-order-test-target.mjs';
import {slaFixture,seedSlaFixture} from './fixtures/management-sla.mjs';

// Dedicated snapshot opt-in; ordinary CI keeps the existing local-stack guard.
// Never load .env or accept an alternate host/database via URL parameters.
async function database(){
 if(process.env.FIELDGRID_STAGING_SMOKE)throw Error('Worker queue fixtures are local only.');
 const value=process.env.FIELDGRID_WORKER_TEST_DATABASE_URL;
 if(!value)return workOrderTestDatabase();
 let url;try{url=new URL(value);}catch{throw Error('Worker fixtures require the isolated local snapshot.');}
 if(!['postgres:','postgresql:'].includes(url.protocol)||url.hostname!=='127.0.0.1'||url.port!=='59433'||url.pathname!=='/fieldgrid_worker_isolated'||url.search||url.hash||decodeURIComponent(url.username)!=='postgres')throw Error('Worker fixtures require the isolated local snapshot.');
 const db=new pg.Client({connectionString:url.href,connectionTimeoutMillis:5000,statement_timeout:8000,idle_in_transaction_session_timeout:60000});
 try{await db.connect();}catch(e){throw safeWorkOrderConnectionError(e);}return db;
}
const flags=['ticketDeliveries','crmNotifications','notificationDeliveries','deferredMail','ticketScans','expiredTicketUploads','expiredSignatureUploads'];

test('Worker readiness: service-only, read-only hints cover due work and recovery',async t=>{
 const db=await database(),f=slaFixture(),ids=Object.fromEntries(['ticket','outbox','ticketDelivery','request','notification','mail','file','report','signature'].map(k=>[k,randomUUID()]));
 const call=async(sql='select public.worker_queue_readiness() data',args=[],role='service_role',claims={role})=>{
  assert.ok(['service_role','authenticated','anon','postgres'].includes(role));await db.query('savepoint operation');
  try{await db.query(`set local role ${role}`);await db.query("select set_config('request.jwt.claims',$1,true)",[JSON.stringify(claims)]);const result=await db.query(sql,args);await db.query('reset role');await db.query("select set_config('request.jwt.claims','{}',true)");await db.query('release savepoint operation');return result.rows[0]?.data??result.rows;}
  catch(e){await db.query('rollback to savepoint operation');await db.query('release savepoint operation');throw e;}
 };
 const ready=()=>call();
 const scenario=async(name,change,flag,expected=true,verify)=>t.test(name,async()=>{
  await db.query('savepoint scenario');try{await change();const result=await ready();assert.equal(result[flag],expected);if(verify)await verify();}finally{await db.query('rollback to savepoint scenario');await db.query('release savepoint scenario');}
 });
 await db.query('begin');
 try{
  await seedSlaFixture(db,f);
  // Transactional, rolled back at suite end; isolate hints from existing local
  // fixture queues while retaining real FK/check constraints for our rows.
  await db.query('truncate private.ticket_deliveries,private.notification_requests,private.notification_deferred_mail,public.ticket_files,private.work_order_signature_intents cascade');
  await db.query("insert into public.tickets(id,tenant_id,number,route,category_id,reporter_user_id,reporter_name,title) values($1,$2,$1::uuid::text,'internal',$3,$4,'FICTITIOUS reporter','FICTITIOUS queue test')",[ids.ticket,f.tenant,f.category,f.staff]);
  await db.query("insert into public.outbox_events(id,tenant_id,event_type,aggregate_type,aggregate_id,payload,idempotency_key,status) values($1,$2,'fixture.worker','fixture',$3,'{}',$1::uuid::text,'sent')",[ids.outbox,f.tenant,ids.ticket]);
  await db.query("insert into private.ticket_deliveries(id,tenant_id,ticket_id,event_id,outbox_id,recipient_id,context,channel,status) values($1,$2,$3,$4,$5,$6,'tenant','email','sent')",[ids.ticketDelivery,f.tenant,ids.ticket,randomUUID(),ids.outbox,f.staff]);
  await db.query("insert into private.notification_requests(id,tenant_id,type_code,source_kind,source_id,source_revision,dedupe_key,prepared_at) values($1,$2,'ticket.changed','fixture',$3,'1',$1::uuid::text,now())",[ids.request,f.tenant,randomUUID()]);
  await db.query("insert into private.notification_deliveries(id,request_id,tenant_id,recipient_user_id,recipient_key,context,channel,snapshot,state,policy_revision) values($1,$2,$3,$4,$4::uuid::text,'backoffice','email','{}','sent',1)",[ids.notification,ids.request,f.tenant,f.staff]);
  await db.query("insert into public.mail_deliveries(id,tenant_id,recipient,template,idempotency_key,status) values($1,$2,'fixture@example.invalid','personnel_invitation',$1::uuid::text,'sent')",[ids.mail,f.tenant]);
  await db.query("insert into private.notification_deferred_mail(mail_id,tenant_id,type_code,context,state,available_at,expires_at) values($1,$2,'ticket.changed','backoffice','sent',now(),now()+interval '1 day')",[ids.mail,f.tenant]);
  await db.query("insert into public.ticket_files(id,tenant_id,category_id,uploader_id,workspace,audience,draft_id,original_name,mime_type,size_bytes,quarantine_path) values($1,$2,$3,$4,'staff','reporter',$5,'FICTITIOUS.png','image/png',4,$1::uuid::text)",[ids.file,f.tenant,f.category,f.staff,randomUUID()]);
  await db.query("insert into public.work_order_report_versions(id,tenant_id,work_order_id,version,snapshot,content_hash,signature_policy,state,created_by,submission_key) values($1,$2,$3,1,'{}',$4,'{}','waiting_signature',$5,$6)",[ids.report,f.tenant,f.workOrder,'a'.repeat(64),f.staff,randomUUID()]);
  await db.query("insert into private.work_order_signature_intents(id,tenant_id,work_order_id,report_id,actor_id,session_id,content_hash,signer_name,signer_capacity,signature_kind,storage_path) values($1,$2,$3,$4,$5,$6,$7,'FICTITIOUS','fixture','customer',$1::uuid::text)",[ids.signature,f.tenant,f.workOrder,ids.report,f.staff,f.sessions.get(f.staff),'a'.repeat(64)]);
  await t.test('empty/terminal queues return exactly seven false booleans',async()=>assert.deepEqual(await ready(),Object.fromEntries(flags.map(k=>[k,false]))));
  await t.test('ACL, empty search path and volatility retain the private table boundary',async()=>{
   const rows=(await db.query("select n.nspname,p.prosecdef,p.provolatile,p.proconfig,has_function_privilege('anon',p.oid,'execute') anon,has_function_privilege('authenticated',p.oid,'execute') authenticated,has_function_privilege('service_role',p.oid,'execute') service from pg_proc p join pg_namespace n on n.oid=p.pronamespace where p.proname='worker_queue_readiness' order by n.nspname")).rows;
   assert.equal(rows.length,2);for(const row of rows){assert.equal(row.prosecdef,row.nspname==='private');assert.equal(row.provolatile,'s');assert.ok(row.proconfig.includes('search_path=""'));assert.equal(row.anon,false);assert.equal(row.authenticated,false);assert.equal(row.service,true);}
  });
  await t.test('anonymous, authenticated and absent/forged role claims fail closed',async()=>{
   for(const role of ['anon','authenticated'])await assert.rejects(call(undefined,[],role,{role:'service_role'}),e=>e.code==='42501');
   for(const claims of [{},{role:'authenticated'},{role:null}])await assert.rejects(call(undefined,[],'service_role',claims),e=>e.code==='42501');
  });
  await scenario('ticket queued work is claimable',()=>db.query("update private.ticket_deliveries set status='queued' where id=$1",[ids.ticketDelivery]),'ticketDeliveries',true,async()=>assert.equal((await call('select public.ticket_delivery_claim(3) data')).length,1));
  await scenario('ticket failed retries are due',()=>db.query("update private.ticket_deliveries set status='failed',attempts=7 where id=$1",[ids.ticketDelivery]),'ticketDeliveries');
  await scenario('ticket expired claimed lease is recovered',()=>db.query("update private.ticket_deliveries set status='claimed',locked_until=now()-interval '1 second' where id=$1",[ids.ticketDelivery]),'ticketDeliveries');
  await scenario('ticket interrupted send is recovered despite exhausted budget/future availability',()=>db.query("update private.ticket_deliveries set status='sending',attempts=99,available_at=now()+interval '1 day',locked_until=now()-interval '1 second' where id=$1",[ids.ticketDelivery]),'ticketDeliveries',true,async()=>{await call('select public.ticket_delivery_claim(3) data');assert.equal((await db.query('select status from private.ticket_deliveries where id=$1',[ids.ticketDelivery])).rows[0].status,'uncertain');});
  await scenario('ticket future retry is not due',()=>db.query("update private.ticket_deliveries set status='failed',available_at=now()+interval '1 day' where id=$1",[ids.ticketDelivery]),'ticketDeliveries',false);
  await scenario('CRM requests are hints only until the producer prepares them',()=>db.query("update private.notification_requests set source_kind='crm',prepared_at=null where id=$1",[ids.request]),'crmNotifications');
  for(const state of ['queued','deferred','failed','claimed'])await scenario(`notification ${state} expiry runs housekeeping even beyond budget`,()=>db.query("update private.notification_deliveries set state=$2,attempts=99,available_at=now()+interval '1 day',expires_at=now()-interval '1 second' where id=$1",[ids.notification,state]),'notificationDeliveries',true,async()=>{await call('select public.notification_delivery_claim(5) data');assert.equal((await db.query('select state from private.notification_deliveries where id=$1',[ids.notification])).rows[0].state,'expired');});
  await scenario('notification due queued work is claimable',()=>db.query("update private.notification_deliveries set state='queued' where id=$1",[ids.notification]),'notificationDeliveries',true,async()=>assert.equal((await call('select public.notification_delivery_claim(5) data')).length,1));
  await scenario('notification interrupted send ignores exhausted retry budget',()=>db.query("update private.notification_deliveries set state='sending',attempts=99,available_at=now()+interval '1 day',locked_until=now()-interval '1 second' where id=$1",[ids.notification]),'notificationDeliveries');
  await scenario('deferred mail due retry is noticed',()=>db.query("update private.notification_deferred_mail set state='failed',attempts=4 where mail_id=$1",[ids.mail]),'deferredMail');
  await scenario('deferred mail interrupted send ignores exhausted budget/future availability',()=>db.query("update private.notification_deferred_mail set state='processing',attempts=99,available_at=now()+interval '1 day',lease_until=now()-interval '1 second' where mail_id=$1",[ids.mail]),'deferredMail',true,async()=>{await call("select public.notification_deferred_mail('claim') data");assert.equal((await db.query('select state from private.notification_deferred_mail where mail_id=$1',[ids.mail])).rows[0].state,'uncertain');});
  await scenario('ticket pending scan is claimable',()=>db.query("update public.ticket_files set scan_status='pending' where id=$1",[ids.file]),'ticketScans',true,async()=>assert.equal((await call('select public.ticket_scan_claim(2) data')).length,1));
  await scenario('ticket stale scan lease can be reclaimed',()=>db.query("update public.ticket_files set scan_status='scanning',scan_locked_until=now()-interval '1 second' where id=$1",[ids.file]),'ticketScans');
  await scenario('ticket future scan retry remains asleep',()=>db.query("update public.ticket_files set scan_status='error',scan_available_at=now()+interval '1 day' where id=$1",[ids.file]),'ticketScans',false);
  await scenario('old unattached upload is eligible for cleanup',()=>db.query("update public.ticket_files set created_at=now()-interval '25 hours' where id=$1",[ids.file]),'expiredTicketUploads',true,async()=>assert.equal((await call('select public.ticket_file_cleanup(25) data')).length,1));
  await scenario('discarded upload is eligible before 24 hours',()=>db.query('update public.ticket_files set deleted_at=now() where id=$1',[ids.file]),'expiredTicketUploads');
  await scenario('live scan lease keeps cleanup asleep',()=>db.query("update public.ticket_files set deleted_at=now(),scan_locked_until=now()+interval '1 minute' where id=$1",[ids.file]),'expiredTicketUploads',false);
  await scenario('old unconsumed signature is a conservative hint without a storage object',()=>db.query("update private.work_order_signature_intents set created_at=now()-interval '25 hours' where id=$1",[ids.signature]),'expiredSignatureUploads',true,async()=>assert.equal((await call('select * from public.expired_work_order_signature_uploads()')).length,0));
  await t.test('repeated reads change neither rows nor leases',async()=>{
   const snapshot=async()=>(await db.query('select (select jsonb_agg(to_jsonb(d)) from private.ticket_deliveries d) tickets,(select jsonb_agg(to_jsonb(d)) from private.notification_deliveries d) notifications,(select jsonb_agg(to_jsonb(d)) from private.notification_deferred_mail d) mail,(select jsonb_agg(to_jsonb(f)) from public.ticket_files f) files')).rows;
   const before=await snapshot(),txid=(await db.query('select txid_current() id')).rows[0].id;assert.deepEqual(await ready(),await ready());assert.deepEqual(await snapshot(),before);assert.equal((await db.query('select txid_current() id')).rows[0].id,txid);
   // Existing fixture writes own locks, so inspect the actual query plan too:
   // the helper contains no modifying CTE, row-lock, advisory or volatile call.
   const body=(await db.query("select prosrc from pg_proc where oid='private.worker_queue_readiness()'::regprocedure")).rows[0].prosrc;assert.doesNotMatch(body,/\b(insert|update|delete|merge|truncate|pg_advisory|pg_try_advisory|for\s+(update|share))\b/i);
  });
 }finally{await db.query('rollback');await db.end();}
});

test('Worker readiness succeeds in an enforced read-only transaction without row/write locks',async()=>{
 const db=await database();
 try{
  await db.query('begin read only');await db.query('set local role service_role');
  await db.query("select set_config('request.jwt.claims','{\"role\":\"service_role\"}',true)");
  const first=(await db.query('select public.worker_queue_readiness() data')).rows[0].data;
  assert.deepEqual(Object.keys(first).sort(),[...flags].sort());assert.ok(Object.values(first).every(v=>typeof v==='boolean'));
  assert.deepEqual((await db.query('select public.worker_queue_readiness() data')).rows[0].data,first);
  const locks=(await db.query("select mode from pg_locks where pid=pg_backend_pid() and locktype in ('relation','tuple','advisory') and mode<>'AccessShareLock'")).rows;
  assert.deepEqual(locks,[]);
 }finally{await db.query('rollback');await db.end();}
});
