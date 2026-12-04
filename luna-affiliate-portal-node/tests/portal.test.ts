import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { db, migrate } from '../src/db.js';
import { affiliateAnalytics, csvCell, reportWindow, validateProfile } from '../src/portal.js';

let anna: number, lisa: number;
const now = Date.parse('2026-12-03T18:00:00Z');
const DAY = 86_400_000;
let sequence = 0;
before(async () => { await migrate(); });
after(async () => { await db.destroy(); });
beforeEach(async () => {
  for (const table of ['audit_events', 'commission_entries', 'payouts', 'orders', 'referral_clicks', 'affiliate_codes', 'affiliates', 'users']) await db(table).delete();
  [anna] = await db('affiliates').insert({ display_name: 'Anna', email: 'anna@example.test', active: true, commission_bps: 1500, encrypted_profile: '', created_at: now });
  [lisa] = await db('affiliates').insert({ display_name: 'Lisa', email: 'lisa@example.test', active: true, commission_bps: 1500, encrypted_profile: '', created_at: now });
});
async function click(affiliateId: number, counted = true, age = DAY, visitor = 'visitor-1', campaign = 'instagram') {
  const id = randomUUID();
  await db('referral_clicks').insert({ id, affiliate_id: affiliateId, counted, code: affiliateId === anna ? 'ANNA' : 'LISA', campaign, visitor_hash: visitor, created_at: now - age });
  return id;
}
async function order(affiliateId: number, overrides: Record<string, unknown> = {}) {
  const serial = ++sequence;
  await db('orders').insert({ shopify_id: `gid://shopify/Order/${serial}`, public_ref: `ORDER-${serial}`, name: '#PRIVATE', affiliate_id: affiliateId, code: affiliateId === anna ? 'ANNA' : 'LISA', currency: 'USD', created_at: now - DAY, updated_at: now, paid_at: now - DAY, financial_status: 'PAID', eligible_cents: 4000, total_cents: 4500, target_commission_cents: 600, commission_bps: 1500, review_reason: '', cancelled: false, test: false, items: '[]', sync_at: now, ...overrides });
}

test('analytics excludes other affiliates, bots and unpaid/review/test/cancelled orders', async () => {
  const ownClick = await click(anna);
  await click(anna, false);
  const otherClick = await click(lisa);
  await order(anna, { click_id: ownClick });
  await order(lisa, { click_id: otherClick, eligible_cents: 99000 });
  for (const override of [{ test: true }, { cancelled: true }, { financial_status: 'PENDING' }, { review_reason: 'Dispute' }, { currency: 'CAD' }]) await order(anna, override);
  const { stats } = await affiliateAnalytics(anna, 30, now);
  assert.equal(stats.clicks, 1);
  assert.equal(stats.visitors, 1);
  assert.equal(stats.orders, 1);
  assert.equal(stats.net_sales_cents, 4000);
  assert.equal(stats.commission_cents, 600);
  assert.equal(stats.click_orders, 1);
  assert.equal(stats.conversion_rate, 100);
});

test('click conversion counts distinct converting clicks, while coupon sales remain eligible', async () => {
  const first = await click(anna);
  await click(anna, true, DAY, 'visitor-1');
  await order(anna, { click_id: first });
  await order(anna, { click_id: first });
  await order(anna);
  const result = await affiliateAnalytics(anna, 30, now);
  assert.equal(result.stats.visitors, 1);
  assert.equal(result.stats.orders, 3);
  assert.equal(result.stats.conversion_rate, 50);
  assert.equal(result.stats.click_orders, 2);
  assert.equal(result.stats.coupon_only_orders, 1);
  assert.equal(result.stats.aov_cents, 4000);
  assert.equal(result.campaigns[0]?.orders, 2);
  assert.equal(result.campaigns[0]?.net_sales_cents, 8000);
});

test('old clicks do not inflate current click conversion and windows exclude future events', async () => {
  const old = await click(anna, true, 31 * DAY);
  await click(anna, true, -DAY);
  await order(anna, { click_id: old });
  await order(anna, { created_at: now + DAY });
  const result = await affiliateAnalytics(anna, 30, now);
  assert.equal(result.stats.clicks, 0);
  assert.equal(result.stats.orders, 1);
  assert.equal(result.stats.click_orders, 0);
  assert.equal(result.stats.conversion_rate, 0);
  assert.equal(result.daily.length, 30);
});

test('campaign analytics exclude old everyday traffic while retaining code-based sales', async () => {
  const everyday = await click(anna, true, DAY, 'everyday-visitor', 'general');
  const named = await click(anna, true, DAY, 'campaign-visitor', 'instagram');
  await order(anna, {click_id:everyday});
  await order(anna, {click_id:named});
  await order(anna);
  const result=await affiliateAnalytics(anna,30,now);
  assert.equal(result.stats.clicks,1);
  assert.equal(result.stats.visitors,1);
  assert.equal(result.stats.click_orders,1);
  assert.equal(result.stats.conversion_rate,100);
  assert.equal(result.stats.orders,3);
  assert.equal(result.stats.commission_cents,1800);
  assert.equal(result.stats.coupon_only_orders,2);
  assert.deepEqual(result.campaigns.map(row=>row.name),['instagram']);
  assert.equal(result.daily.reduce((sum,row)=>sum+row.clicks,0),1);
  assert.equal(result.daily.reduce((sum,row)=>sum+row.orders,0),1);
  assert.equal(result.stats.campaign_aov_cents,4000);
});

test('an explicitly named general campaign remains a campaign', async () => {
  const id=await click(anna, true, DAY, 'campaign-visitor', 'general');
  await db('referral_clicks').where({id}).update({campaign_tracked:true});
  await order(anna,{click_id:id});
  const result=await affiliateAnalytics(anna,30,now);
  assert.equal(result.stats.clicks,1);
  assert.equal(result.stats.click_orders,1);
  assert.equal(result.campaigns[0]?.name,'general');
});

test('report windows are restricted and CSV export neutralizes formula prefixes', () => {
  assert.equal(reportWindow('7', now).days, 7);
  assert.equal(reportWindow('3650', now).days, 30);
  assert.equal(reportWindow(['90'], now).days, 30);
  assert.equal(csvCell('=HYPERLINK("example")'), '"\'=HYPERLINK(""example"")"');
  assert.equal(csvCell('normal,"value"'), '"normal,""value"""');
});

test('profile validation requires a valid destination and discards secrets and extra fields', () => {
  assert.ok(validateProfile({ payout_method: 'paypal' }).error);
  assert.ok(validateProfile({ paypal: 'not-an-email' }).error);
  assert.ok(validateProfile({ youtube: 'javascript:alert(1)' }).error);
  assert.ok(validateProfile({ phone: 'x'.repeat(41) }).error);
  assert.ok(validateProfile({ venmo: ['unexpected-array'] }).error);
  const result = validateProfile({ full_name: ' Anna ', payout_method: 'venmo', venmo: '@anna', current_password: 'secret', is_admin: 'true' });
  assert.equal(result.error, null);
  assert.equal(result.values.full_name, 'Anna');
  assert.equal(result.values.venmo, '@anna');
  assert.equal(result.values.current_password, undefined);
  assert.equal(result.values.is_admin, undefined);
});
