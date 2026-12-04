import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { db, migrate } from '../src/db.js';
import { app } from '../src/app.js';
import { encrypt, fingerprint } from '../src/crypto.js';
import { config } from '../src/config.js';

let affiliateId: number, applicationId: number;
const adminToken = 'a'.repeat(64), affiliateToken = 'b'.repeat(64);
before(async () => {
  await migrate();
  const now = Date.now();
  const [adminId] = await db('users').insert({ email: 'render-owner@example.test', full_name: 'Owner', is_admin: true, active: true, created_at: now });
  const [userId] = await db('users').insert({ email: 'render-anna@example.test', full_name: 'Anna', is_admin: false, active: true, created_at: now });
  [affiliateId] = await db('affiliates').insert({ user_id: userId, display_name: 'Anna', email: 'render-anna@example.test', encrypted_profile: encrypt({ payout_method: 'paypal', paypal: 'render-pay@example.test' }), created_at: now });
  await db('affiliate_codes').insert({ affiliate_id: affiliateId, code: 'ANNA' });
  [applicationId] = await db('applications').insert({ full_name: 'New Applicant', email: 'applicant@example.test', preferred_code: 'NEW', encrypted_details: encrypt({ instagram: '@test', why_join: 'Share the brand.' }), created_at: now });
  await db('user_security').insert({ user_id: adminId, totp_confirmed: true, encrypted_totp_secret: encrypt({ secret: 'JBSWY3DPEHPK3PXP' }) });
  for (const [raw, user] of [[adminToken, adminId], [affiliateToken, userId]] as const) await db('sessions').insert({ token_hash: fingerprint(raw), user_id: user, data: JSON.stringify({ mfa_verified: true }), csrf_token: 'c'.repeat(64), created_at: now, expires_at: now + 60_000 });
});
after(async () => { await db.destroy(); });

test('public pages and approved logo render through actual Express middleware', async () => {
  for (const url of ['/login', '/apply']) {
    const result = await request(app).get(url).expect(200);
    assert.match(result.text, /Luna/);
    assert.doesNotMatch(result.text, /campaign|estimated unique visitors|Tracked-link purchase/i);
    assert.match(result.headers['cache-control'], /no-store/);
    if (url === '/apply') {
      assert.doesNotMatch(result.text, /preferred_code|Preferred code/);
      assert.match(result.text, /assigns your code when approving/);
    }
  }
  await request(app).get('/application').expect(302).expect('location', '/apply');
  await request(app).get('/assets/luna-lux-logo.webp').expect(200).expect('Content-Type', /image\/webp/);
  await request(app).get('/health').expect(200);
});
test('login and application forms preserve browser origins while rejecting forged submissions', async () => {
  for (const path of ['/login', '/apply']) {
    const agent = request.agent(app);
    const page = await agent.get(path).expect(200);
    // Browser navigation POSTs under no-referrer use Origin: null. Verify the
    // actual page policy as well as the token/origin boundary, not just router mocks.
    assert.equal(page.headers['referrer-policy'], 'same-origin');
    const csrf = page.text.match(/name="_csrf" value="([a-f0-9]{64})"/)?.[1];
    assert.ok(csrf);
    for (const origin of ['null', 'https://untrusted.example']) {
      await agent.post(path).set('Origin', origin).type('form').send({ _csrf: csrf }).expect(403);
    }
    await agent.post(path).set('Origin', config.publicUrl).type('form').send({}).expect(403);
    const accepted = await agent.post(path).set('Origin', config.publicUrl).type('form').send({ _csrf: csrf }).expect(400);
    assert.doesNotMatch(accepted.text, /This form expired or could not be verified/);
    assert.match(accepted.text, path === '/login' ? /email or password was not recognized/ : /Enter your full name/);
  }
});
test('affiliate pages render and cannot access any admin page', async () => {
  for (const url of ['/', '/orders', '/links', '/payouts', '/profile', '/security']) {
    const result = await request(app).get(url).set('Cookie', `ll_portal=${affiliateToken}`).expect(200);
    assert.match(result.text, /Luna/);
    assert.doesNotMatch(result.text, /campaign|estimated unique visitors|Tracked-link purchase/i);
    if (url === '/' || url === '/links') assert.ok(result.text.includes(`value="${config.storeUrl}?ref=ANNA"`));
    if (url === '/links') {
      assert.match(result.text, /Copy code/);
      assert.doesNotMatch(result.text, /campaign|visitor|tracked.link/i);
    }
  }
  const legacy = await request(app).get('/r/ANNA?campaign=instagram').expect(302);
  assert.equal(legacy.headers['set-cookie'], undefined);
  assert.equal(new URL(legacy.headers.location).search, '?ref=ANNA');
  const csv = await request(app).get('/orders.csv').set('Cookie', `ll_portal=${affiliateToken}`).expect(200);
  assert.doesNotMatch(csv.text, /tracked|click|campaign/i);
  await request(app).get('/manage').set('Cookie', `ll_portal=${affiliateToken}`).expect(403);
});
test('MFA verified owner management pages render with empty and populated records', async () => {
  for (const url of ['/manage', '/manage/affiliates', `/manage/affiliates/${affiliateId}`, '/manage/applications', `/manage/applications/${applicationId}`, '/manage/payouts', `/manage/payouts/${affiliateId}`, '/security']) {
    const result = await request(app).get(url).set('Cookie', `ll_portal=${adminToken}`).expect(200);
    assert.match(result.text, /Luna/);
    assert.doesNotMatch(result.text, /campaign|estimated unique visitors|Tracked-link purchase/i);
  }
});

test('demo records render explicit simulation labels without transfer instructions', async () => {
  const now = Date.now();
  const [orderId] = await db('orders').insert({demo:true,shopify_id:'demo:render:1',public_ref:'DEMO-RENDER-1',affiliate_id:affiliateId,code:'ANNA',financial_status:'PAID',created_at:now,eligible_cents:10000,target_commission_cents:1500});
  await db('commission_entries').insert({affiliate_id:affiliateId,order_id:orderId,amount_cents:1500,available_at:now-1,reason:'Demo commission'});
  const review = await request(app).get(`/manage/payouts/${affiliateId}`).set('Cookie',`ll_portal=${adminToken}`).expect(200);
  assert.match(review.text,/Record simulated payout/);
  assert.match(review.text,/No payment was sent/);
  assert.doesNotMatch(review.text,/I have already sent|After sending/);
  const orders = await request(app).get('/orders').set('Cookie',`ll_portal=${affiliateToken}`).expect(200);
  assert.match(orders.text,/DEMO · No real purchase/);
  assert.match(orders.text,/Do not send money/);
});
