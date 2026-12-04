import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { randomBytes } from 'node:crypto';
import { db, migrate } from '../src/db.js';
import { applicationsRouter } from '../src/applications.js';
import { csrfProtection, sessionMiddleware } from '../src/auth.js';
import { decrypt, encrypt, fingerprint } from '../src/crypto.js';

const app = express();
app.use(express.urlencoded({ extended: false }), sessionMiddleware, csrfProtection);
app.use((_req, res, next) => { res.render = ((view: string, values: any) => res.json({ view, ...values })) as any; next(); });
app.use(applicationsRouter);
app.use((error: Error, _req: any, res: any, _next: any) => res.status(500).json({ error: error.message }));
let adminId: number, admin: { cookie: string; csrf: string };
before(async () => { await migrate(); });
after(async () => { await db.destroy(); });
beforeEach(async () => {
  for (const table of ['audit_events', 'commission_entries', 'payouts', 'orders', 'referral_clicks', 'invitations', 'applications', 'affiliate_codes', 'affiliates', 'customer_identities', 'user_security', 'sessions', 'users', 'rate_limits', 'sync_state']) await db(table).delete();
  [adminId] = await db('users').insert({ email: 'owner@example.test', full_name: 'Owner', is_admin: true, active: true });
  await db('user_security').insert({ user_id: adminId, totp_confirmed: true });
  admin = await session(adminId);
});
async function session(userId?: number) {
  const raw = randomBytes(32).toString('hex'), csrf = randomBytes(32).toString('hex');
  await db('sessions').insert({ token_hash: fingerprint(raw), user_id: userId || null, csrf_token: csrf, data: JSON.stringify({ mfa_verified: true }), expires_at: Date.now() + 3600000 });
  return { cookie: `ll_portal=${raw}`, csrf };
}
function submit(current: { cookie: string; csrf: string }, overrides: any = {}) {
  return request(app).post('/apply').set('Cookie', current.cookie).type('form').send({ _csrf: current.csrf, full_name: 'Anna Full Name', email: 'anna@example.test', preferred_code: 'ANNA', promotion_plan: 'Post gym hair tips', accepted_terms: 'on', phone: '5551234567', ...overrides });
}
async function application(overrides: any = {}) {
  const [id] = await db('applications').insert({ full_name: 'Anna', email: 'anna@example.test', encrypted_details: encrypt({ phone: '5551234567' }), preferred_code: 'ANNA', status: 'pending', ...overrides }); return id;
}
function approve(id: number, overrides: any = {}) {
  return request(app).post(`/manage/applications/${id}`).set('Cookie', admin.cookie).type('form').send({ _csrf: admin.csrf, action: 'approve', display_name: 'Anna', code: 'ANNA', commission_percent: '15', shopify_code_confirmed: 'on', ...overrides });
}

test('public application requires CSRF and terms; contact fields are encrypted', async () => {
  const browser = await session();
  await submit(browser, { _csrf: '' }).expect(403);
  await submit(browser, { accepted_terms: '' }).expect(400);
  await submit(browser).expect(302).expect('Location', '/application');
  const saved = await db('applications').first();
  assert.equal(saved.user_id, null); assert.equal(saved.status, 'pending');
  assert.equal(saved.preferred_code, '');
  assert.equal((await db('affiliate_codes')).length, 0);
  assert.doesNotMatch(saved.encrypted_details, /5551234567/);
  assert.equal(decrypt<any>(saved.encrypted_details).phone, '5551234567');
  await db('applications').where({ id: saved.id }).update({ review_note: 'PRIVATE owner assessment' });
  const status = await request(app).get('/application').set('Cookie', browser.cookie).expect(200);
  assert.equal(status.body.application.full_name, 'Anna Full Name');
  assert.doesNotMatch(status.text, /PRIVATE|review_note|phone/);
});

test('duplicate email cannot overwrite or claim another application', async () => {
  const [userId] = await db('users').insert({ email: 'anna@example.test', full_name: 'Original' });
  const id = await application({ user_id: userId, full_name: 'Original' });
  const attacker = await session();
  await submit(attacker, { full_name: 'Attacker' }).expect(302);
  const row = await db('applications').where({ id }).first();
  assert.equal(row.full_name, 'Original'); assert.equal(row.user_id, userId);
  const status = await request(app).get('/application').set('Cookie', attacker.cookie).expect(200);
  assert.equal(status.body.application, null); assert.equal(status.body.genericReceipt, true);
});

test('same email does not link a Shopify applicant until explicit approval', async () => {
  const [userId] = await db('users').insert({ email: 'anna@example.test', full_name: 'Shopify Anna' });
  const [affiliateId] = await db('affiliates').insert({ display_name: 'Anna', email: 'anna@example.test', active: true, encrypted_profile: encrypt({ payout_method: 'venmo', venmo: '@original' }) });
  await db('affiliate_codes').insert({ affiliate_id: affiliateId, code: 'ANNA' });
  const browser = await session(userId);
  await submit(browser, { email: 'other@example.test' }).expect(302);
  const row = await db('applications').first();
  assert.equal(row.email, 'anna@example.test'); assert.equal((await db('affiliates').where({ id: affiliateId }).first()).user_id, null);
  await approve(row.id).expect(400);
  await approve(row.id, { existing_affiliate_id: affiliateId }).expect(200);
  const linked = await db('affiliates').where({ id: affiliateId }).first();
  assert.equal(linked.user_id, userId); assert.equal(decrypt<any>(linked.encrypted_profile).venmo, '@original');
  assert.equal((await db('applications').where({ id: row.id }).first()).status, 'approved');
  await approve(row.id, { existing_affiliate_id: affiliateId }).expect(400);
});

test('anonymous approval creates an invitation and never links an existing local email account', async () => {
  const [userId] = await db('users').insert({ email: 'anna@example.test', full_name: 'Local Anna' });
  const id = await application();
  const approved = await approve(id).expect(200);
  assert.match(approved.body.inviteUrl, /\/join\/[a-f0-9]{64}$/);
  const affiliate = await db('affiliates').where({ email: 'anna@example.test' }).first();
  assert.equal(affiliate.user_id, null); assert.notEqual(affiliate.user_id, userId);
});

test('Shopify principal with null local email uses its verified customer email', async () => {
  const [userId] = await db('users').insert({ email: null, full_name: 'Shopify Anna' });
  await db('customer_identities').insert({ user_id: userId, issuer: 'https://shopify.com/authentication/test', subject: 'customer-123', customer_id: 'gid://shopify/Customer/123', email: 'verified@example.test' });
  const browser = await session(userId);
  const form = await request(app).get('/apply').set('Cookie', browser.cookie).expect(200);
  assert.equal(form.body.values.email, 'verified@example.test');
  await submit(browser, { email: 'attacker-selected@example.test' }).expect(302);
  const row = await db('applications').where({ user_id: userId }).first();
  assert.equal(row.email, 'verified@example.test');
  await db('applications').where({ id: row.id }).delete();
  await db('customer_identities').where({ user_id: userId }).update({ email: '' });
  await submit(browser, { email: 'attacker-selected@example.test' }).expect(400);
  assert.equal(Number((await db('applications').count('* as n').first())?.n), 0);
});

test('non-admin cannot review applications and rejection grants no access', async () => {
  const [userId] = await db('users').insert({ email: 'member@example.test', full_name: 'Member' });
  const member = await session(userId), id = await application();
  await request(app).get(`/manage/applications/${id}`).set('Cookie', member.cookie).expect(403);
  await request(app).post(`/manage/applications/${id}`).set('Cookie', member.cookie).type('form').send({ _csrf: member.csrf, action: 'approve' }).expect(403);
  await approve(id, { action: 'reject', review_note: 'Internal note' }).expect(200);
  assert.equal((await db('applications').where({ id }).first()).status, 'rejected');
  assert.equal(Number((await db('affiliates').count('* as n').first())?.n), 0);
});

 test('only the approving owner selects a new affiliate code', async () => {
  const id = await application({preferred_code:'LEGACY-REQUEST'});
  const page = await request(app).get(`/manage/applications/${id}`).set('Cookie',admin.cookie).expect(200);
  assert.equal(page.body.values.code,'');
  await approve(id,{code:''}).expect(400);
  assert.equal((await db('applications').where({id}).first()).status,'pending');
  await approve(id,{code:'OWNER-ASSIGNED'}).expect(200);
  const codes = await db('affiliate_codes');
  assert.deepEqual(codes.map(row=>row.code),['OWNER-ASSIGNED']);
});
