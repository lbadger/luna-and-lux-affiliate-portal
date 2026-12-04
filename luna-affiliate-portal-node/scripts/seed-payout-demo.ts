import { db } from '../dist/db.js';
import { balance, reconcileOrder } from '../dist/commission.js';
import { config } from '../dist/config.js';

// Explicit operator action only. Never called by migration, startup, or Shopify sync.
try {
  if (!process.argv.includes('--confirm-live-demo')) throw new Error('Use --confirm-live-demo to create clearly marked sample orders in the configured portal database.');
  const index = process.argv.indexOf('--code');
  const code = index >= 0 ? String(process.argv[index + 1] || '').toUpperCase() : '';
  if (!/^[A-Z0-9_-]{2,40}$/.test(code)) throw new Error('Supply the approved affiliate code with --code.');
  const mapping = await db('affiliate_codes').where({code}).first();
  const affiliate = mapping && await db('affiliates').where({id:mapping.affiliate_id,active:true}).first();
  if (!affiliate) throw new Error('An active affiliate with that code is required.');
  if (await db('orders').where({affiliate_id:affiliate.id}).whereNot('demo',true).first()) throw new Error('This walkthrough requires an affiliate with no real orders so sample balances remain unambiguous.');
  const now = Date.now(), day = 86400000;
  const examples = [
    {number:1,cents:10000,age:config.commissionHoldDays+5},
    {number:2,cents:20000,age:config.commissionHoldDays+4},
    {number:3,cents:8000,age:0},
  ];
  for (const example of examples) {
    const id = `demo:payout-walkthrough:${code}:${example.number}`;
    if (await db('orders').where({shopify_id:id}).first()) continue;
    const timestamp = now - example.age*day;
    const order = await reconcileOrder({
      shopify_id:id,demo:true,name:`DEMO-${code}-${example.number}`,currency:'USD',
      created_at:timestamp,updated_at:now,paid_at:timestamp,financial_status:'PAID',
      eligible_cents:example.cents,total_cents:example.cents,discount_codes:[code],
      items:[{title:'Demo purchase — no product shipped',quantity:1}],test:false,cancelled:false,
    });
    await db('orders').where({id:order.id}).update({public_ref:`DEMO-${code}-${example.number}`});
  }
  await db('audit_events').insert({event:'demo_orders_seeded',object_id:String(affiliate.id),detail:'Owner-authorized payout walkthrough; no Shopify purchases or money transfers.',created_at:now});
  console.log(JSON.stringify({affiliateId:affiliate.id,code,balance:await balance(affiliate.id),reviewPath:`/manage/payouts/${affiliate.id}`,note:'Sample orders only. Payout remains unrecorded for the owner walkthrough.'}));
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Demo setup failed.');
  process.exitCode = 1;
} finally { await db.destroy(); }
