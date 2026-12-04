import { before, after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { db, migrate, storage } from '../src/db.js';
import { Engine } from '../src/store.js';
import { encrypt, fingerprint } from '../src/crypto.js';
import { reconcileOrder, recordPayout, balance, type OrderSnapshot } from '../src/commission.js';
import { rateLimit } from '../src/auth.js';
import { config } from '../src/config.js';

const second = new Engine({...config.dynamodb});
const other = second.database();
before(async()=>{await migrate();});
after(async()=>{second.client.destroy();await db.destroy();});
beforeEach(async()=>{
  for(const table of ['sessions','user_security','customer_identities','invitations','applications','audit_events','commission_entries','payouts','orders','referral_clicks','affiliate_codes','affiliates','users','sync_state','rate_limits']) {
    while(await db(table).limit(25).delete()) {}
  }
});
async function fixture() {
  const [owner]=await db('users').insert({email:'owner@example.test',is_admin:true});
  const profile=encrypt({payout_method:'paypal',paypal:'test@example.test'});
  const [affiliate]=await db('affiliates').insert({display_name:'Concurrency test',encrypted_profile:profile});
  await db('affiliate_codes').insert({affiliate_id:affiliate,code:'RACE'});
  const now=Date.now();
  const order:OrderSnapshot={shopify_id:'gid://shopify/Order/concurrency-test',currency:'USD',created_at:now-1000,updated_at:now,paid_at:now-31*86400_000,financial_status:'PAID',eligible_cents:10000,total_cents:10000,discount_codes:['RACE']};
  const input={affiliateId:affiliate,actorId:owner,reference:'TEST-REFERENCE',expectedCents:1500,destinationFingerprint:fingerprint(profile)};
  return {owner,affiliate,profile,order,input};
}
test('independent clients reconcile duplicate deliveries exactly once',async()=>{
  const {order,affiliate}=await fixture();
  await Promise.all(Array.from({length:6},(_,i)=>reconcileOrder(order,i%2?db:other)));
  assert.equal((await db('orders').count('* as n').first()).n,1);
  assert.equal((await db('commission_entries').count('* as n').first()).n,1);
  assert.equal((await balance(affiliate)).earned_cents,1500);
});
test('concurrent payout attempts settle once and preserve raw ledger records',async()=>{
  const {order,input,affiliate}=await fixture();await reconcileOrder(order);
  const before=(await storage.exportItems()).filter(r=>r.pk==='commission_entries'&&r.sk.startsWith('ROW#'));
  const results=await Promise.allSettled([recordPayout(input,db),recordPayout(input,other)]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.equal((await balance(affiliate)).paid_cents,1500);
  assert.equal((await balance(affiliate)).available_cents,0);
  assert.deepEqual((await storage.exportItems()).filter(r=>r.pk==='commission_entries'&&r.sk.startsWith('ROW#')),before);
});
test('refund racing a payout cannot lose debt or pay the same entries twice',async()=>{
  const {order,input,affiliate}=await fixture();await reconcileOrder(order);
  const [payout,refund]=await Promise.allSettled([recordPayout(input,other),reconcileOrder({...order,updated_at:order.updated_at+1000,eligible_cents:4000,financial_status:'PARTIALLY_REFUNDED'},db)]);
  assert.equal(refund.status,'fulfilled');
  const summary=await balance(affiliate);assert.equal(summary.earned_cents,600);
  assert.equal(summary.paid_cents,payout.status==='fulfilled'?1500:0);
  assert.equal(summary.available_cents,payout.status==='fulfilled'?-900:600);
});
test('a payout settles more than 100 ledger entries atomically',async()=>{
  const {order,input,affiliate}=await fixture();const row=await reconcileOrder(order);
  for(let batch=0;batch<3;batch++)await db('commission_entries').insert(Array.from({length:40},()=>({affiliate_id:affiliate,order_id:row.id,amount_cents:1,reason:'Controlled test adjustment',available_at:0,created_at:Date.now()})));
  await recordPayout({...input,expectedCents:1620});
  assert.equal((await balance(affiliate)).available_cents,0);
  assert.equal((await db('commission_entries').whereNotNull('payout_id').count('* as n').first()).n,121);
});
test('rate limits remain exact under concurrent requests',async()=>{
  const results=await Promise.all(Array.from({length:8},()=>rateLimit('concurrent-key',3,60000)));
  assert.equal(results.filter(Boolean).length,5);
  assert.equal((await db('rate_limits').first()).count,8);
});
test('collection queries paginate beyond DynamoDB one-megabyte pages',async()=>{
  await db('sync_state').insert(Array.from({length:14},(_,i)=>({key:`large-${i}`,value:'x'.repeat(90000)})));
  const rows=await db('sync_state').orderBy('key');assert.equal(rows.length,14);
  assert.equal(rows.reduce((sum,row)=>sum+row.value.length,0),1260000);
});
test('oversized transactions fail with no partial changes',async()=>{
  await assert.rejects(db.transaction(async tx=>{
    await tx('sync_state').insert(Array.from({length:105},(_,i)=>({key:`too-large-${i}`,value:'x'})));
  }),(e:any)=>e.code==='STORE_CAPACITY');
  assert.equal((await db('sync_state').count('* as n').first()).n,0);
});
test('uniqueness, rollback, nullable identities and references remain enforced',async()=>{
  await db('users').insert([{email:null},{email:null}]);
  await assert.rejects(db.transaction(async tx=>{await tx('users').insert({email:'same@example.test'});await tx('users').insert({email:'same@example.test'});}),(e:any)=>e.code==='STORE_DUPLICATE');
  assert.equal((await db('users').count('* as n').first()).n,2);
  await assert.rejects(async()=>{await db('affiliate_codes').insert({affiliate_id:99999,code:'ORPHAN'});});
  assert.equal((await db('affiliate_codes').count('* as n').first()).n,0);
});
test('portable export restores data and counters into an empty DynamoDB table',async()=>{
  await fixture();const items=await storage.exportItems();
  const destination=new Engine({...config.dynamodb,table:`luna-test-${process.pid+1000000}`,test:true});
  const restored=destination.database();
  try {
    await destination.initialize();await destination.importItems(items);
    assert.deepEqual((await destination.exportItems()).sort((a,b)=>(a.pk+a.sk).localeCompare(b.pk+b.sk)),items.sort((a,b)=>(a.pk+a.sk).localeCompare(b.pk+b.sk)));
    const previous=await restored('users').first();const [next]=await restored('users').insert({email:'next@example.test'});assert.ok(next>previous.id);
    await assert.rejects(destination.importItems(items));
  } finally {await restored.destroy();}
});
