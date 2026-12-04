import test, { before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import * as OTPAuth from 'otpauth';
import { db, migrate } from '../src/db.js';
import { encrypt, fingerprint } from '../src/crypto.js';
import { authRouter, sessionMiddleware, csrfProtection, requireAdmin, requireAffiliate, hashPassword, verifyPassword, createInvitation, checkTotp, rateLimit } from '../src/auth.js';

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(sessionMiddleware);
app.use((req, res, next) => { res.render = ((view: string, values: Record<string, unknown> = {}) => res.json({ view, ...res.locals, ...values })) as typeof res.render; next(); });
app.use(csrfProtection);
app.use(authRouter);
app.get('/manage', requireAdmin, (_req, res) => res.send('admin'));
app.get('/', requireAffiliate, (_req, res) => res.send('affiliate'));
app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(500).send(error.message));

before(async () => { await migrate(); });
beforeEach(async () => {
  for (const table of ['audit_events', 'invitations', 'user_security', 'customer_identities', 'affiliate_codes', 'applications', 'affiliates', 'sessions', 'users', 'rate_limits']) await db(table).delete();
});
after(async () => { await db.destroy(); });

test('scrypt passwords verify, wrong passwords fail, missing accounts do not authenticate', async () => {
  const hash = await hashPassword('Long-test-password-8371!');
  assert.equal(await verifyPassword('Long-test-password-8371!', hash), true);
  assert.equal(await verifyPassword('Wrong-test-password!', hash), false);
  assert.equal(await verifyPassword('Long-test-password-8371!', null), false);
});

test('CSRF rejects missing tokens before login', async () => {
  const agent = request.agent(app);
  await agent.get('/login').expect(200);
  await agent.post('/login').type('form').send({ email: 'anna@example.test', password: 'anything' }).expect(403);
});

test('invitation registration is single use and enables only affiliate access', async () => {
  const ids = await db('affiliates').insert({ display_name: 'Anna', email: 'anna@example.test', active: true, commission_bps: 1500, created_at: Date.now() });
  const raw = await createInvitation(Number(ids[0]));
  const row = await db('invitations').first();
  assert.notEqual(row.token_hash, raw);
  const agent = request.agent(app);
  const page = await agent.get(`/join/${raw}`).expect(200);
  await agent.post(`/join/${raw}`).type('form').send({ _csrf: page.body.csrfToken, password: 'Long-test-password-8371!', passwordConfirm: 'Long-test-password-8371!' }).expect(302).expect('location', '/');
  await agent.get('/').expect(200);
  await agent.get('/manage').expect(403);
  await request(app).get(`/join/${raw}`).expect(410);
  assert.ok((await db('invitations').first()).used_at);
});

test('administrator password alone requires authenticator enrollment', async () => {
  await db('users').insert({ email: 'owner@example.test', password_hash: await hashPassword('Owner-test-password-8371!'), full_name: 'Owner', is_admin: true, active: true, created_at: Date.now() });
  const agent = request.agent(app);
  const page = await agent.get('/login');
  await agent.post('/login').type('form').send({ _csrf: page.body.csrfToken, email: 'owner@example.test', password: 'Owner-test-password-8371!' }).expect(302);
  await agent.get('/manage').expect(302).expect('location', '/security');
});

test('TOTP codes cannot be replayed', async () => {
  const ids = await db('users').insert({ email: 'otp@example.test', full_name: 'OTP', is_admin: false, active: true, created_at: Date.now() });
  const userId = Number(ids[0]);
  const secret = new OTPAuth.Secret({ size: 20 }).base32;
  await db('user_security').insert({ user_id: userId, encrypted_totp_secret: encrypt({ secret }), totp_confirmed: true, last_totp_step: -1 });
  const code = new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secret), period: 30, digits: 6 }).generate();
  assert.equal(await checkTotp(userId, code), true);
  assert.equal(await checkTotp(userId, code), false);
});

test('session token and rate-limit identifiers are hashed at rest', async () => {
  const page = await request(app).get('/login');
  const cookie = page.headers['set-cookie'][0].split(';')[0].split('=')[1];
  const session = await db('sessions').first();
  assert.equal(session.token_hash, fingerprint(cookie));
  assert.notEqual(session.token_hash, cookie);
  assert.equal(await rateLimit('private@example.test', 1, 60000), false);
  assert.equal(await rateLimit('private@example.test', 1, 60000), true);
  assert.ok(!(await db('rate_limits').first()).key.includes('private'));
});
