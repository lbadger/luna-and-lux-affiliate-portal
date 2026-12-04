import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
process.env.SHOPIFY_SHOP='luna-test.myshopify.com';
process.env.SHOPIFY_WEBHOOK_SECRET='unit-test-webhook-secret-never-live';
process.env.SHOPIFY_ACCESS_TOKEN='unit-test-token-never-live';
const {db,migrate}=await import('../src/db.js');
const {config}=await import('../src/config.js');
const {moneyCents,normalizeOrder,ShopifyClient,ShopifyError,ShopifyNotFound,orderGid}=await import('../src/shopify.js');
const {trackingRouter,webhookHandler,visitorToken}=await import('../src/tracking.js');
const {processWebhooks,syncShopify,claimEvent}=await import('../src/worker.js');
const app=express();
app.post('/webhooks/shopify',express.raw({type:'application/json',limit:'2mb'}),webhookHandler);
app.use(trackingRouter);
app.use((_error:any,_req:any,res:any,_next:any)=>res.sendStatus(500));
const bag=(amount:string,currencyCode='USD')=>({shopMoney:{amount,currencyCode}});
function fixture(overrides:Record<string,any>={}) {
  return {id:'gid://shopify/Order/12345',name:'#1001',createdAt:'2026-11-15T12:00:00Z',updatedAt:'2026-11-15T12:01:00Z',cancelledAt:null,test:false,currencyCode:'USD',discountCodes:['anna'],displayFinancialStatus:'PAID',fullyPaid:true,customAttributes:[],currentTotalPriceSet:bag('118.80'),refundDiscrepancySet:bag('0.00'),disputes:[],...overrides};
}
function line(id='gid://shopify/LineItem/1',amount='90.00',extra:Record<string,any>={}) {
  return {id,title:'Hair perfume',variantTitle:'Golden Hour',quantity:2,currentQuantity:2,isGiftCard:false,priceAfterAllDiscountsBeforeTaxesSet:bag(amount),...extra};
}
let affiliateId:number;
before(async()=>{await migrate();});
beforeEach(async()=>{
  for(const table of ['commission_entries','payouts','orders','webhook_events','sync_state','referral_clicks','affiliate_codes','invitations','applications','affiliates','sessions','rate_limits','audit_events','customer_identities','user_security','users']) await db(table).delete();
  [affiliateId]=await db('affiliates').insert({display_name:'Anna',email:'anna@example.test',active:true,commission_bps:1500,encrypted_profile:'',created_at:Date.now()});
  await db('affiliate_codes').insert({affiliate_id:affiliateId,code:'ANNA'});
});
after(async()=>{await db.destroy();});
function webhook(body:object,topic='orders/paid',eventId=randomUUID(), shop=config.shopifyShop,signature?:string) {
  const raw=JSON.stringify(body);
  return request(app).post('/webhooks/shopify').set('Content-Type','application/json').set('X-Shopify-Hmac-Sha256',signature??createHmac('sha256',config.shopifyWebhookSecret).update(raw).digest('base64')).set('X-Shopify-Shop-Domain',shop).set('X-Shopify-Topic',topic).set('X-Shopify-Webhook-Id',eventId).send(raw);
}
test('decimal amounts use exact rounding and reject invalid/unsafe values',()=>{
  assert.equal(moneyCents({amount:'10.005'}),1001); assert.equal(moneyCents({amount:'-10.005'}),-1001);
  assert.equal(moneyCents({amount:'0.29'}),29);
  for(const value of ['NaN','Infinity','1e4','1000000001','',null]) assert.throws(()=>moneyCents({amount:value}),ShopifyError);
  assert.throws(()=>orderGid(9007199254740993),ShopifyError);
});
test('order base is remaining net merchandise, excluding gift cards, tax and shipping',()=>{
  const result=normalizeOrder(fixture(),[line(),line('gid://shopify/LineItem/2','20.00',{isGiftCard:true})],1234);
  assert.equal(result.eligible_cents,9000); assert.equal(result.total_cents,11880);
  assert.deepEqual(result.discount_codes,['ANNA']); assert.equal(result.paid_at,1234);
  assert.deepEqual(result.items[0],{title:'Hair perfume · Golden Hour',quantity:2});
});
test('refund discrepancies and unresolved disputes require review',()=>{
  const disputed=normalizeOrder(fixture({refundDiscrepancySet:bag('1.00'),disputes:[{status:'NEEDS_RESPONSE'}]}),[line()]);
  assert.match(disputed.review_reason,/Refund amount differs/); assert.match(disputed.review_reason,/Payment dispute/);
  assert.equal(normalizeOrder(fixture({disputes:[{status:'WON'}]}),[line()]).review_reason,'');
  assert.throws(()=>normalizeOrder(fixture(),[line('x','10',{priceAfterAllDiscountsBeforeTaxesSet:bag('10','CAD')})]),/currency is inconsistent/);
});
test('missing dispute/refund data is not silently accepted as payable',()=>{
  assert.throws(()=>normalizeOrder(fixture({disputes:null}),[line()]),ShopifyError);
  assert.throws(()=>normalizeOrder(fixture({refundDiscrepancySet:null}),[line()]),ShopifyError);
  const result=normalizeOrder(fixture({displayFinancialStatus:'PENDING'}),[line()]); assert.equal(result.paid_at,null);
});
test('complete order pagination is required and never mixes changed snapshots',async()=>{
  let calls=0;
  const fetcher:typeof fetch=async(_url,init)=>{
    const payload=JSON.parse(String(init?.body)); calls++;
    assert.equal(init?.redirect,'error'); assert.equal(payload.query.includes('customer'),false);
    const first=calls===1; const changed=calls===2;
    const order=fixture({updatedAt:changed||calls>2?'2026-11-15T12:02:00Z':'2026-11-15T12:01:00Z',lineItems:{nodes:[line(`gid://shopify/LineItem/${calls}`)],pageInfo:{hasNextPage:first,endCursor:first?'next':null}}});
    return new Response(JSON.stringify({data:{order}}),{status:200});
  };
  const result=await new ShopifyClient(fetcher).fetchOrder('12345');
  assert.equal(calls,3); assert.equal(result.items.length,1); assert.equal(result.eligible_cents,9000);
});
test('repeating pagination cursor fails instead of paying incomplete/doubled data',async()=>{
  let call=0;
  const fetcher:typeof fetch=async()=>new Response(JSON.stringify({data:{order:fixture({lineItems:{nodes:[line(`gid://shopify/LineItem/${++call}`)],pageInfo:{hasNextPage:true,endCursor:'loop'}}})}}));
  await assert.rejects(()=>new ShopifyClient(fetcher).fetchOrder('12345'),/pagination cursor/);
});
test('verified webhook is durable, deduplicated, and stores no buyer payload',async()=>{
  const id=randomUUID(); const body={id:12345,email:'buyer@example.test',shipping_address:{address1:'Private address'},total_price:'99999'};
  assert.equal((await webhook(body,'orders/paid',id)).status,200);
  assert.equal((await webhook(body,'orders/paid',id)).status,200);
  const rows=await db('webhook_events').select('*'); assert.equal(rows.length,1);
  assert.equal(rows[0].shopify_order_id,'gid://shopify/Order/12345');
  assert.equal(JSON.stringify(rows).includes('buyer@example.test'),false); assert.equal(JSON.stringify(rows).includes('99999'),false);
});
test('tampered HMAC, wrong shop and invalid event IDs never queue events',async()=>{
  assert.equal((await webhook({id:12345},'orders/paid',randomUUID(),config.shopifyShop,Buffer.alloc(32).toString('base64'))).status,401);
  assert.equal((await webhook({id:12345},'orders/paid',randomUUID(),'other.myshopify.com')).status,403);
  assert.equal((await webhook({id:12345},'orders/paid','bad event id')).status,400);
  assert.equal((await db('webhook_events')).length,0);
});
test('refund webhook queues order ID and uninstall disables sync immediately',async()=>{
  assert.equal((await webhook({id:999,order_id:12345},'refunds/create')).status,200);
  assert.equal((await db('webhook_events').first()).shopify_order_id,'gid://shopify/Order/12345');
  assert.equal((await webhook({id:555},'app/uninstalled')).status,200);
  assert.equal((await db('sync_state').where({key:'shopify_disabled'}).first()).value,'uninstalled');
});
test('referral redirect records scoped click and signed visitor cookie without arbitrary redirects',async()=>{
  const agent=request.agent(app);
  const first=await agent.get('/r/anna?campaign=instagram&redirect=https://evil.example').set('User-Agent','Mozilla/5.0');
  assert.equal(first.status,302); const url=new URL(first.headers.location);
  assert.equal(url.origin,new URL(config.storeUrl).origin); assert.equal(url.searchParams.get('ref'),'ANNA'); assert.equal(url.searchParams.get('utm_campaign'),'instagram');
  assert.match(url.searchParams.get('ll_click')!,/^[0-9a-f-]{36}$/);
  await agent.get('/r/ANNA?campaign=tiktok').set('User-Agent','Mozilla/5.0');
  const rows=await db('referral_clicks'); assert.equal(rows.length,2); assert.equal(rows[0].visitor_hash,rows[1].visitor_hash);
  assert.equal(rows[0].affiliate_id,affiliateId); assert.equal(rows[0].campaign_tracked,true); assert.match(rows[0].visitor_hash,/^[0-9a-f]{64}$/);
  assert.equal(first.headers['cache-control'],'no-store');
});
test('crawler previews, HEAD and explicit prefetch do not inflate click totals',async()=>{
  await request(app).head('/r/ANNA?campaign=instagram');
  await request(app).get('/r/ANNA?campaign=instagram').set('User-Agent','facebookexternalhit/1.1');
  await request(app).get('/r/ANNA?campaign=instagram').set('Purpose','prefetch');
  assert.equal((await db('referral_clicks')).length,0);
});
test('everyday and invalid-campaign redirects have no click tracking or visitor cookie',async()=>{
  for(const suffix of ['', '?campaign=', '?campaign=%3Cscript%3E', '?campaign=one&campaign=two']) {
    const response=await request(app).get('/r/ANNA'+suffix).set('User-Agent','Mozilla/5.0').expect(302);
    const target=new URL(response.headers.location);
    assert.equal(target.searchParams.get('ref'),'ANNA');
    assert.equal(target.searchParams.has('ll_click'),false);
    assert.equal(target.searchParams.has('utm_campaign'),false);
    assert.equal(response.headers['set-cookie'],undefined);
  }
  assert.equal((await db('referral_clicks')).length,0);
  await db('affiliates').where({id:affiliateId}).update({active:false});
  assert.equal((await request(app).get('/r/ANNA')).status,404);
});
test('tampering with signed visitor token generates a new visitor',()=>{
  const first=visitorToken(''); assert.equal(visitorToken(first.token).id,first.id);
  assert.notEqual(visitorToken(`${first.id}.${'0'.repeat(64)}`).id,first.id);
});
test('worker reconciles authoritative snapshot once despite duplicate deliveries',async()=>{
  await webhook({id:12345,total_price:'99999'});
  const snapshot=normalizeOrder(fixture(),[line()]);
  const client={fetchOrder:async()=>snapshot};
  assert.equal(await processWebhooks({client}),1); assert.equal(await processWebhooks({client}),0);
  await webhook({id:12345,total_price:'0.01'});
  assert.equal(await processWebhooks({client}),1);
  const entries=await db('commission_entries'); assert.equal(entries.length,1); assert.equal(Number(entries[0].amount_cents),1350);
});
test('failed sweep leaves checkpoint unchanged; successful sweep commits progress',async()=>{
  const old='2026-11-01T00:00:00.000Z'; await db('sync_state').insert({key:'shopify_last_sync',value:old,updated_at:Date.now()});
  const client={grantedScopes:async()=>new Set(['read_orders','read_all_orders']),async *listUpdatedOrderIds(){yield 'gid://shopify/Order/12345';},fetchOrder:async()=>{throw new ShopifyError('Temporary failure.');}};
  await assert.rejects(()=>syncShopify({client}),ShopifyError);
  assert.equal((await db('sync_state').where({key:'shopify_last_sync'}).first()).value,old);
  const good={...client,fetchOrder:async()=>normalizeOrder(fixture(),[line()])};
  assert.equal(await syncShopify({client:good}),1);
  assert.notEqual((await db('sync_state').where({key:'shopify_last_sync'}).first()).value,old);
});
test('missing order marks review hold and event can be retried without deleting ledger',async()=>{
  const snapshot=normalizeOrder(fixture(),[line()]); await webhook({id:12345});
  await processWebhooks({client:{fetchOrder:async()=>snapshot}});
  await webhook({id:12345});
  await processWebhooks({client:{fetchOrder:async()=>{throw new ShopifyNotFound('Unavailable.');}}});
  assert.match((await db('orders').first()).review_reason,/unavailable/);
  assert.equal((await db('commission_entries')).length,1);
  assert.equal((await db('webhook_events').where({status:'error'})).length,1);
});
test('event claims are exclusive and exhausted retries do not run',async()=>{
  await webhook({id:12345});
  const claimed=await claimEvent(); assert.equal(claimed.status,'processing'); assert.equal(await claimEvent(),null);
  await db('webhook_events').where({id:claimed.id}).update({status:'error',attempts:8,updated_at:Date.now()-99999999});
  assert.equal(await claimEvent(),null);
});
