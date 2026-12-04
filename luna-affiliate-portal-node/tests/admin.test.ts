import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { randomBytes } from 'node:crypto';
import { db, migrate } from '../src/db.js';
import { adminRouter, commissionBps } from '../src/admin.js';
import { csrfProtection, hashPassword, sessionMiddleware } from '../src/auth.js';
import { encrypt, fingerprint } from '../src/crypto.js';

const app = express();
app.use(express.urlencoded({ extended: false }), sessionMiddleware, csrfProtection);
app.use((_req, res, next) => { res.render = ((view: string, values: any) => res.json({ view, ...values })) as any; next(); });
app.use(adminRouter);
app.use((error: Error, _req: any, res: any, _next: any) => res.status(500).json({ error: error.message }));
const password = 'very-long-test-password';
let adminId: number, affiliateId: number, adminCookie: string, csrf: string, passwordHash: string;
before(async () => { await migrate(); passwordHash = await hashPassword(password); });
after(async () => { await db.destroy(); });
beforeEach(async () => {
  for (const table of ['audit_events', 'commission_entries', 'payouts', 'orders', 'referral_clicks', 'invitations', 'applications', 'affiliate_codes', 'affiliates', 'customer_identities', 'user_security', 'sessions', 'users', 'rate_limits', 'sync_state']) await db(table).delete();
  [adminId] = await db('users').insert({ email: 'owner@example.test', full_name: 'Owner', is_admin: true, active: true, password_hash: passwordHash });
  await db('user_security').insert({ user_id: adminId, totp_confirmed: true });
  [affiliateId] = await db('affiliates').insert({ display_name: 'Anna', email: 'anna@example.test', encrypted_profile: encrypt({ payout_method: 'venmo', venmo: '@anna-private' }), active: true });
  await db('affiliate_codes').insert({ affiliate_id: affiliateId, code: 'ANNA' });
  const session = await makeSession(adminId); adminCookie = session.cookie; csrf = session.csrf;
});
async function makeSession(userId?: number, mfa = true) {
  const raw = randomBytes(32).toString('hex'), token = randomBytes(32).toString('hex');
  await db('sessions').insert({ token_hash: fingerprint(raw), user_id: userId || null, csrf_token: token, data: JSON.stringify({ mfa_verified: mfa }), expires_at: Date.now() + 3600000 });
  return { cookie: `ll_portal=${raw}`, csrf: token };
}
async function earned(amount = 1500) {
  const [id] = await db('orders').insert({ shopify_id: randomBytes(8).toString('hex'), public_ref: randomBytes(8).toString('hex'), affiliate_id: affiliateId, financial_status: 'PAID', eligible_cents: 10000, target_commission_cents: amount });
  await db('commission_entries').insert({ affiliate_id: affiliateId, order_id: id, amount_cents: amount, available_at: Date.now() - 1, reason: 'commission' });
}
async function review() { return (await request(app).get(`/manage/payouts/${affiliateId}`).set('Cookie', adminCookie).expect(200)).body; }
function pay(values: any) { return request(app).post(`/manage/payouts/${affiliateId}`).set('Cookie', adminCookie).type('form').send({ _csrf: csrf, current_password: password, confirmed: 'on', reference: 'VENMO-1234', ...values }); }

test('admin pages require role, confirmed MFA, and CSRF on writes', async () => {
  await request(app).get('/manage/affiliates').expect(302).expect('Location', '/login');
  const [userId] = await db('users').insert({ email: 'member@example.test', full_name: 'Member' });
  const member = await makeSession(userId);
  await request(app).get('/manage/payouts').set('Cookie', member.cookie).expect(403);
  const noMfa = await makeSession(adminId, false);
  await request(app).get('/manage').set('Cookie', noMfa.cookie).expect(302).expect('Location', '/login/mfa');
  await request(app).post('/manage').set('Cookie', adminCookie).type('form').send({ action: 'sync' }).expect(403);
  assert.equal(await db('sync_state').count('* as n').first().then(r => Number(r?.n)), 0);
});

test('affiliate directory supports code search and creates exact commission rates', async () => {
  const result = await request(app).get('/manage/affiliates?q=anna&status=not_enrolled').set('Cookie', adminCookie).expect(200);
  assert.equal(result.body.affiliates.length, 1);
  assert.equal(result.body.affiliates[0].display_name, 'Anna');
  assert.equal(commissionBps('15.25'), 1525);
  assert.throws(() => commissionBps('100.01'));
  await request(app).post('/manage').set('Cookie', adminCookie).type('form').send({ _csrf: csrf, action: 'create', display_name: 'Lisa', email: 'LISA@EXAMPLE.TEST', code: 'lisa', commission_percent: '15.25', active: 'on', shopify_code_confirmed: 'on' }).expect(302);
  const lisa = await db('affiliates').where({ email: 'lisa@example.test' }).first();
  assert.equal(lisa.commission_bps, 1525);
  assert.equal((await db('affiliate_codes').where({ affiliate_id: lisa.id }).first()).code, 'LISA');
});

test('changing an unclaimed email invalidates old invitations', async () => {
  const invited = await request(app).post(`/manage/affiliates/${affiliateId}`).set('Cookie', adminCookie).type('form').send({ _csrf: csrf, action: 'invite' }).expect(200);
  assert.match(invited.body.inviteUrl, /\/join\/[a-f0-9]{64}$/);
  await request(app).post(`/manage/affiliates/${affiliateId}`).set('Cookie', adminCookie).type('form').send({ _csrf: csrf, action: 'edit', display_name: 'Anna', email: 'new@example.test', commission_percent: '15', active: 'on' }).expect(200);
  assert.ok((await db('invitations').where({ affiliate_id: affiliateId }).first()).used_at);
});

test('payout rejects forged review, wrong password, stale amount and changed destination', async () => {
  await earned();
  const initial = await review();
  await pay({ payout_token: initial.payoutToken + 'x', expected_cents: 1500 }).expect(400);
  await pay({ payout_token: initial.payoutToken, expected_cents: 1500, current_password: 'wrong' }).expect(400);
  await earned(100);
  const stale = await pay({ payout_token: initial.payoutToken, expected_cents: 1500 }).expect(400);
  assert.match(stale.body.error, /balance changed/i);
  const updated = await review();
  await db('affiliates').where({ id: affiliateId }).update({ encrypted_profile: encrypt({ payout_method: 'venmo', venmo: '@changed' }) });
  const destination = await pay({ payout_token: updated.payoutToken, expected_cents: 1600 }).expect(400);
  assert.match(destination.body.error, /preferences changed/i);
  assert.equal(Number((await db('payouts').count('* as n').first())?.n), 0);
});

test('recording a payout is once-only and CSV omits private payment destination', async () => {
  await earned();
  const initial = await review();
  await pay({ payout_token: initial.payoutToken, expected_cents: 1500, reference: '=formula' }).expect(302);
  await pay({ payout_token: initial.payoutToken, expected_cents: 1500, reference: '=formula' }).expect(400);
  assert.equal(Number((await db('payouts').count('* as n').first())?.n), 1);
  const csv = await request(app).get('/manage/payouts/export').set('Cookie', adminCookie).expect(200);
  assert.match(csv.text, /"'=formula"/);
  assert.doesNotMatch(csv.text, /anna-private|encrypted_destination/);
  const final = await review(); assert.equal(final.summary.available_cents, 0); assert.equal(final.summary.paid_cents, 1500);
});

test('demo payouts require explicit simulation and are excluded from payment exports', async () => {
  await db('affiliates').where({id:affiliateId}).update({encrypted_profile:''});
  await earned();
  await db('orders').update({demo:true, public_ref:'DEMO-ORDER'});
  const context = await review();
  assert.equal(context.demoPayout, true);
  assert.equal(context.canPay, true);
  const values = {expected_cents:1500,payout_token:context.payoutToken,reference:'DEMO-WALKTHROUGH-1'};
  await pay(values).expect(400);
  assert.equal((await db('payouts')).length,0);
  await pay({...values,simulation:'on'}).expect(302);
  assert.equal((await db('payouts').first()).demo,true);
  const exported = await request(app).get('/manage/payouts/export').set('Cookie',adminCookie).expect(200);
  assert.doesNotMatch(exported.text,/DEMO-WALKTHROUGH-1/);
});

test('real payouts cannot be labeled simulated and mixed balances are blocked', async () => {
  await earned();
  let context = await review();
  await pay({expected_cents:1500,payout_token:context.payoutToken,reference:'DEMO-NOT-REAL',simulation:'on'}).expect(400);
  const real = await db('orders').first();
  await earned();
  await db('orders').whereNot('id',real.id).update({demo:true});
  context = await review();
  assert.equal(context.mixedPayout,true);
  assert.equal(context.canPay,false);
  await pay({expected_cents:3000,payout_token:context.payoutToken,reference:'DEMO-MIXED',simulation:'on'}).expect(400);
  assert.equal((await db('payouts')).length,0);
});
