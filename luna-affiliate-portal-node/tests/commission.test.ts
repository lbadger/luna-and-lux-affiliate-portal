import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { db, migrate } from '../src/db.js';
import { config } from '../src/config.js';
import { decrypt, encrypt, fingerprint } from '../src/crypto.js';
import { balance, commissionCents, LedgerError, reconcileOrder, recordPayout, type OrderSnapshot } from '../src/commission.js';

const DAY = 86_400_000;
let affiliateId: number;
let otherAffiliateId: number;
let adminId: number;
let memberId: number;
let profileCipher: string;
let sequence = 0;

before(async () => { await migrate(); });
after(async () => { await db.destroy(); });
beforeEach(async () => {
  for (const table of ['sync_state', 'audit_events', 'commission_entries', 'payouts', 'orders', 'referral_clicks', 'affiliate_codes', 'affiliates', 'users']) {
    await db(table).delete();
  }
  const now = Date.now();
  [adminId] = await db('users').insert({ email: 'owner@example.test', full_name: 'Owner', is_admin: true, active: true, created_at: now });
  [memberId] = await db('users').insert({ email: 'anna@example.test', full_name: 'Anna', is_admin: false, active: true, created_at: now });
  profileCipher = encrypt({ payout_method: 'paypal', paypal: 'anna-pay@example.test' });
  [affiliateId] = await db('affiliates').insert({ user_id: memberId, display_name: 'Anna', email: 'anna@example.test', active: true, commission_bps: 1500, encrypted_profile: profileCipher, created_at: now });
  [otherAffiliateId] = await db('affiliates').insert({ display_name: 'Lisa', email: 'lisa@example.test', active: true, commission_bps: 1500, encrypted_profile: encrypt({ payout_method: 'venmo', venmo: '@lisa-pay' }), created_at: now });
  await db('affiliate_codes').insert([{ affiliate_id: affiliateId, code: 'ANNA' }, { affiliate_id: otherAffiliateId, code: 'LISA' }]);
});

function snapshot(overrides: Partial<OrderSnapshot> = {}): OrderSnapshot {
  const now = Date.now();
  return {
    shopify_id: `gid://shopify/Order/${++sequence}`,
    name: '#1001', currency: 'USD', created_at: now - 1000, updated_at: now,
    paid_at: now - (config.commissionHoldDays + 1) * DAY,
    financial_status: 'PAID', eligible_cents: 10_000, total_cents: 11_050,
    discount_codes: ['ANNA'], cancelled: false, test: false,
    items: [{ title: 'Sweet Trouble', quantity: 2 }], ...overrides,
  };
}

function payout(reference: string, amount = 1500) {
  return recordPayout({ affiliateId, actorId: adminId, reference, expectedCents: amount, destinationFingerprint: fingerprint(profileCipher) });
}

test('integer commission rounding is half-up without floating point drift', () => {
  assert.equal(commissionCents(3, 1500), 0);
  assert.equal(commissionCents(10, 1500), 2);
  assert.equal(commissionCents(1999, 1500), 300);
  assert.equal(commissionCents(Number.MAX_SAFE_INTEGER, 10_000), Number.MAX_SAFE_INTEGER);
  assert.throws(() => commissionCents(100, 10_001), LedgerError);
  assert.throws(() => commissionCents(1.5, 1500), LedgerError);
});

test('duplicate snapshots create exactly one order and immutable commission entry', async () => {
  const order = snapshot({ discount_codes: [' anna ', 'ANNA'] });
  await reconcileOrder(order);
  await reconcileOrder(order);
  assert.equal(Number((await db('orders').count({ n: '*' }).first())?.n), 1);
  assert.equal(Number((await db('commission_entries').count({ n: '*' }).first())?.n), 1);
  assert.deepEqual(await balance(affiliateId), { earned_cents: 1500, pending_cents: 0, available_cents: 1500, paid_cents: 0, adjustments_cents: 0 });
});

test('stale snapshots cannot undo a newer refund', async () => {
  const original = snapshot();
  await reconcileOrder(original);
  await reconcileOrder({ ...original, updated_at: original.updated_at + 1000, financial_status: 'PARTIALLY_REFUNDED', eligible_cents: 4000 });
  await reconcileOrder(original);
  assert.equal((await balance(affiliateId)).earned_cents, 600);
  assert.equal((await db('orders').first()).eligible_cents, 4000);
});

test('commission rate freezes per order and new orders use the current rate', async () => {
  const original = snapshot();
  await reconcileOrder(original);
  await db('affiliates').where({ id: affiliateId }).update({ commission_bps: 2000 });
  await reconcileOrder({ ...original, updated_at: original.updated_at + 1000, eligible_cents: 8000 });
  const fresh = await reconcileOrder(snapshot());
  assert.equal(fresh.commission_bps, 2000);
  assert.equal((await db('orders').where({ shopify_id: original.shopify_id }).first()).commission_bps, 1500);
  assert.equal((await balance(affiliateId)).earned_cents, 3200);
});

test('unpaid orders create no earnings and first payment starts a persistent hold', async () => {
  const original = snapshot({ financial_status: 'PENDING', paid_at: null });
  await reconcileOrder(original);
  assert.equal((await balance(affiliateId)).earned_cents, 0);
  await reconcileOrder({ ...original, updated_at: original.updated_at + 1000, financial_status: 'PAID', paid_at: Date.now() });
  const paid = await db('orders').where({ shopify_id: original.shopify_id }).first();
  await reconcileOrder({ ...original, updated_at: original.updated_at + 2000, financial_status: 'PAID', paid_at: Date.now() + DAY, eligible_cents: 12_000 });
  assert.equal((await db('orders').where({ id: paid.id }).first()).paid_at, paid.paid_at);
  const result = await balance(affiliateId);
  assert.equal(result.earned_cents, 1800);
  assert.equal(result.pending_cents, config.commissionHoldDays ? 1800 : 0);
});

test('test, cancelled, foreign-currency and incomplete-review orders are excluded', async () => {
  await reconcileOrder(snapshot({ test: true }));
  await reconcileOrder(snapshot({ cancelled: true }));
  await reconcileOrder(snapshot({ currency: 'CAD' }));
  await reconcileOrder(snapshot({ review_reason: 'Refund details incomplete.' }));
  assert.equal((await balance(affiliateId)).earned_cents, 0);
  assert.equal((await db('commission_entries').count({ n: '*' }).first())?.n, 0);
});

test('multiple affiliate codes require review; attribution cannot silently switch', async () => {
  const ambiguous = await reconcileOrder(snapshot({ discount_codes: ['ANNA', 'LISA'] }));
  assert.equal(ambiguous.affiliate_id, null);
  assert.match(ambiguous.review_reason, /Multiple affiliate/);
  const original = snapshot();
  await reconcileOrder(original);
  const changed = await reconcileOrder({ ...original, updated_at: original.updated_at + 1000, discount_codes: ['LISA'] });
  assert.equal(changed.affiliate_id, affiliateId);
  assert.match(changed.review_reason, /changed after initial/);
  assert.equal((await balance(otherAffiliateId)).earned_cents, 0);
  assert.equal((await balance(affiliateId)).earned_cents, 0);
});

test('removed attribution code reverses prior earnings rather than silently retaining commissions', async () => {
  const original = snapshot();
  await reconcileOrder(original);
  const changed = await reconcileOrder({ ...original, updated_at: original.updated_at + 1000, discount_codes: [] });
  assert.match(changed.review_reason, /no longer present/);
  assert.equal((await balance(affiliateId)).earned_cents, 0);
  assert.equal((await db('commission_entries').where('amount_cents', '<', 0).first()).amount_cents, -1500);
});

test('only independently attributed, counted, same-affiliate recent clicks may link', async () => {
  const now = Date.now();
  const validId = randomUUID();
  const wrongId = randomUUID();
  const oldId = randomUUID();
  const botId = randomUUID();
  await db('referral_clicks').insert([
    { id: validId, affiliate_id: affiliateId, code: 'ANNA', campaign: 'gym', visitor_hash: 'a'.repeat(64), counted: true, created_at: now - DAY },
    { id: wrongId, affiliate_id: otherAffiliateId, code: 'LISA', campaign: 'gym', visitor_hash: 'b'.repeat(64), counted: true, created_at: now - DAY },
    { id: oldId, affiliate_id: affiliateId, code: 'ANNA', campaign: 'gym', visitor_hash: 'c'.repeat(64), counted: true, created_at: now - 31 * DAY },
    { id: botId, affiliate_id: affiliateId, code: 'ANNA', campaign: 'gym', visitor_hash: 'd'.repeat(64), counted: false, created_at: now - DAY },
  ]);
  assert.equal((await reconcileOrder(snapshot({ click_id: validId }))).click_id, validId);
  for (const id of [wrongId, oldId, botId, 'not-a-uuid']) {
    assert.equal((await reconcileOrder(snapshot({ click_id: id }))).click_id, null);
  }
  assert.equal((await reconcileOrder(snapshot({ click_id: validId, discount_codes: [] }))).click_id, null);
});

test('recording a payout encrypts its destination, marks existing entries, and leaves an audit trail', async () => {
  await reconcileOrder(snapshot());
  const recorded = await payout('PAYPAL-123');
  assert.equal(recorded.amount_cents, 1500);
  assert.deepEqual(decrypt(recorded.encrypted_destination), { method: 'paypal', destination: 'anna-pay@example.test' });
  assert.equal((await db('commission_entries').first()).payout_id, recorded.id);
  assert.equal((await db('audit_events').where({ event: 'payout_recorded' }).first()).actor_id, adminId);
  assert.deepEqual(await balance(affiliateId), { earned_cents: 1500, pending_cents: 0, available_cents: 0, paid_cents: 1500, adjustments_cents: 0 });
});

test('refunds after payout create immediate debt and offset future earnings without rewriting history', async () => {
  const original = snapshot();
  await reconcileOrder(original);
  const paid = await payout('PAYPAL-ORIGINAL');
  const originalEntry = await db('commission_entries').where({ payout_id: paid.id }).first();
  await reconcileOrder({ ...original, updated_at: original.updated_at + 1000, financial_status: 'REFUNDED', eligible_cents: 0 });
  assert.equal((await balance(affiliateId)).available_cents, -1500);
  assert.deepEqual(await db('commission_entries').where({ id: originalEntry.id }).first(), originalEntry);
  await reconcileOrder(snapshot({ eligible_cents: 20_000 }));
  assert.equal((await balance(affiliateId)).available_cents, 1500);
  await payout('PAYPAL-NEXT', 1500);
  const result = await balance(affiliateId);
  assert.equal(result.earned_cents, 3000);
  assert.equal(result.paid_cents, 3000);
  assert.equal(result.available_cents, 0);
  assert.equal(result.adjustments_cents, -1500);
});

test('payout rejects stale amounts, changed destinations, non-admin actors and invalid review tokens', async () => {
  await reconcileOrder(snapshot());
  await assert.rejects(payout('AMOUNT-CHANGED', 1000), (e: any) => e.code === 'amount_changed');
  await assert.rejects(recordPayout({ affiliateId, actorId: memberId, reference: 'NOT-ADMIN', expectedCents: 1500, destinationFingerprint: fingerprint(profileCipher) }), (e: any) => e.code === 'forbidden');
  await assert.rejects(recordPayout({ affiliateId, actorId: adminId, reference: 'NO-REVIEW', expectedCents: 1500, destinationFingerprint: '' }), (e: any) => e.code === 'review_required');
  await db('affiliates').where({ id: affiliateId }).update({ encrypted_profile: encrypt({ payout_method: 'paypal', paypal: 'new@example.test' }) });
  await assert.rejects(payout('DESTINATION-CHANGED'), (e: any) => e.code === 'destination_changed');
  assert.equal((await db('payouts').count({ n: '*' }).first())?.n, 0);
});

test('duplicate references and disabled affiliates or administrators cannot record payouts', async () => {
  await reconcileOrder(snapshot());
  await payout('UNIQUE-REFERENCE');
  await reconcileOrder(snapshot());
  await assert.rejects(payout('UNIQUE-REFERENCE'), (e: any) => e.code === 'duplicate_reference');
  await db('affiliates').where({ id: affiliateId }).update({ active: false });
  await assert.rejects(payout('INACTIVE'), (e: any) => e.code === 'affiliate_inactive');
  await db('affiliates').where({ id: affiliateId }).update({ active: true });
  await db('users').where({ id: adminId }).update({ active: false });
  await assert.rejects(payout('INACTIVE-ADMIN'), (e: any) => e.code === 'forbidden');
});

test('unmatured balances and missing payout destinations are not payable', async () => {
  const original = snapshot({ paid_at: Date.now() + DAY });
  await reconcileOrder(original);
  await assert.rejects(payout('TOO-EARLY'), (e: any) => e.code === 'no_balance');
  await db('commission_entries').update({ available_at: Date.now() - 1000 });
  profileCipher = encrypt({});
  await db('affiliates').where({ id: affiliateId }).update({ encrypted_profile: profileCipher });
  await assert.rejects(payout('NO-DESTINATION'), (e: any) => e.code === 'destination_missing');
  assert.equal((await db('payouts').count({ n: '*' }).first())?.n, 0);
});

test('disconnected Shopify integration blocks payout records until orders can be refreshed', async () => {
  await reconcileOrder(snapshot());
  await db('sync_state').insert({ key: 'shopify_disabled', value: 'uninstalled', updated_at: Date.now() });
  await assert.rejects(payout('DISCONNECTED'), (e: any) => e.code === 'shopify_disconnected');
  assert.equal((await db('payouts').count({ n: '*' }).first())?.n, 0);
});

test('unavailable-order review holds positive entries while retaining immutable earnings history', async () => {
  const order = await reconcileOrder(snapshot());
  await db('orders').where({ id: order.id }).update({ review_reason: 'Order cannot be fetched; administrator review required.' });
  const result = await balance(affiliateId);
  assert.equal(result.earned_cents, 1500);
  assert.equal(result.pending_cents, 1500);
  assert.equal(result.available_cents, 0);
  await assert.rejects(payout('ON-REVIEW'), (e: any) => e.code === 'no_balance');
});

test('invalid snapshots are rejected before any financial records are written', async () => {
  for (const data of [snapshot({ eligible_cents: 1.5 }), snapshot({ eligible_cents: -100 }), snapshot({ currency: 'usd' }), snapshot({ updated_at: NaN })]) {
    await assert.rejects(reconcileOrder(data), LedgerError);
  }
  assert.equal((await db('orders').count({ n: '*' }).first())?.n, 0);
});
