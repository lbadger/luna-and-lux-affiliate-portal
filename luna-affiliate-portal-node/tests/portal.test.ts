import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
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
async function order(affiliateId: number, overrides: Record<string, unknown> = {}) {
  const serial = ++sequence;
  await db('orders').insert({ shopify_id: `gid://shopify/Order/${serial}`, public_ref: `ORDER-${serial}`, name: '#PRIVATE', affiliate_id: affiliateId, code: affiliateId === anna ? 'ANNA' : 'LISA', currency: 'USD', created_at: now - DAY, updated_at: now, paid_at: now - DAY, financial_status: 'PAID', eligible_cents: 4000, total_cents: 4500, target_commission_cents: 600, commission_bps: 1500, review_reason: '', cancelled: false, test: false, items: '[]', sync_at: now, ...overrides });
}

test('sales reporting excludes other affiliates and ineligible orders', async () => {
  await order(anna);
  await order(lisa, { eligible_cents: 99000 });
  for (const override of [{ test: true }, { cancelled: true }, { financial_status: 'PENDING' }, { review_reason: 'Dispute' }, { currency: 'CAD' }]) await order(anna, override);
  const { stats } = await affiliateAnalytics(anna, 30, now);
  assert.deepEqual(stats, {orders:1, net_sales_cents:4000, commission_cents:600, aov_cents:4000, code_uses:5});
});

test('sales reporting retains code-based totals and excludes old and future orders', async () => {
  await order(anna);
  await order(anna, {eligible_cents:6000, target_commission_cents:900});
  await order(anna, {created_at:now - 31*DAY});
  await order(anna, {created_at:now + DAY});
  const { stats } = await affiliateAnalytics(anna, 30, now);
  assert.deepEqual(stats, {orders:2, net_sales_cents:10000, commission_cents:1500, aov_cents:5000, code_uses:2});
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
