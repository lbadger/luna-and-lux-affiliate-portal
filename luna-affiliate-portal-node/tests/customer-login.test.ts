import test, { before, beforeEach, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { db, migrate } from '../src/db.js';
import { config } from '../src/config.js';
import { sessionMiddleware, createInvitation } from '../src/auth.js';
import { customerLoginRouter } from '../src/customer-login.js';

const app = express();
app.use(sessionMiddleware);
app.use(customerLoginRouter);
let keys: Awaited<ReturnType<typeof generateKeyPair>>;
let otherKeys: Awaited<ReturnType<typeof generateKeyPair>>;
let nonce = '';
let subject = 'customer-1';
let email = 'anna@example.test';
let claimChanges: Record<string, unknown> = {};
let wrongSignature = false;
let calls: { url: string; options?: RequestInit }[] = [];
const issuer = 'https://shopify.com/authentication/store-1';

before(async () => {
  await migrate();
  keys = await generateKeyPair('RS256');
  otherKeys = await generateKeyPair('RS256');
  mock.method(globalThis, 'fetch', async (input: string | URL | Request, options?: RequestInit) => {
    const url = String(input);
    calls.push({ url, options });
    let body: unknown;
    if (url.endsWith('/.well-known/openid-configuration')) body = { issuer, authorization_endpoint: 'https://accounts.example.test/authorize', token_endpoint: 'https://accounts.example.test/token', jwks_uri: 'https://accounts.example.test/jwks', id_token_signing_alg_values_supported: ['RS256'] };
    else if (url.endsWith('/.well-known/customer-account-api')) body = { graphql_api: 'https://accounts.example.test/graphql' };
    else if (url.endsWith('/token')) {
      const now = Math.floor(Date.now() / 1000);
      const id = await new SignJWT({ iss: issuer, aud: 'client-id', sub: subject, nonce, iat: now, exp: now + 300, ...claimChanges })
        .setProtectedHeader({ alg: 'RS256', kid: 'key-1' }).sign(wrongSignature ? otherKeys.privateKey : keys.privateKey);
      body = { access_token: 'access-secret', id_token: id, refresh_token: 'refresh-secret' };
    } else if (url.endsWith('/jwks')) body = { keys: [{ ...await exportJWK(keys.publicKey), kid: 'key-1', alg: 'RS256', use: 'sig' }] };
    else if (url.endsWith('/graphql')) body = { data: { customer: { id: 'gid://shopify/Customer/1001', emailAddress: { emailAddress: email } } } };
    else throw new Error('Unexpected network destination');
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
});

beforeEach(async () => {
  for (const table of ['audit_events', 'invitations', 'user_security', 'customer_identities', 'affiliate_codes', 'applications', 'affiliates', 'sessions', 'users', 'rate_limits']) await db(table).delete();
  Object.assign(config, { customerLoginEnabled: true, customerAccountDomain: 'store.example.test', customerClientId: 'client-id', customerClientSecret: 'client-secret', customerClientType: 'confidential', customerRedirectUri: 'https://portal.example.test/login/shopify/callback', publicUrl: 'https://portal.example.test', customerAllowedEndpointHosts: ['accounts.example.test', 'shopify.com'] });
  nonce = ''; subject = 'customer-1'; email = 'anna@example.test'; claimChanges = {}; wrongSignature = false; calls = [];
});
after(async () => { mock.restoreAll(); await db.destroy(); });

async function begin(agent: ReturnType<typeof request.agent>, query = '') {
  const start = await agent.get(`/login/shopify${query}`).expect(302);
  const url = new URL(start.headers.location);
  nonce = url.searchParams.get('nonce')!;
  return { state: url.searchParams.get('state')!, url };
}
async function finish(agent: ReturnType<typeof request.agent>, state: string) {
  return agent.get('/login/shopify/callback').query({ state, code: 'single-use-code' });
}

test('new verified customer can apply without being approved; tokens are discarded', async () => {
  const agent = request.agent(app);
  const flow = await begin(agent);
  const response = await finish(agent, flow.state);
  assert.equal(response.headers.location, '/apply');
  const user = await db('users').first();
  assert.equal(Boolean(user.is_admin), false);
  assert.equal(user.password_hash, null);
  assert.equal((await db('affiliates')).length, 0);
  const session = await db('sessions').where('user_id', user.id).first();
  assert.ok(!session.data.includes('access-secret'));
  assert.ok(!session.data.includes('refresh-secret'));
  assert.ok(!session.data.includes('shopify_challenge'));
});

test('same email does not link Shopify identity to administrator', async () => {
  const owner = await db('users').insert({ email, full_name: 'Owner', is_admin: true, active: true, created_at: Date.now() });
  const agent = request.agent(app);
  await finish(agent, (await begin(agent)).state);
  const identity = await db('customer_identities').first();
  assert.notEqual(identity.user_id, owner[0]);
  const user = await db('users').where('id', identity.user_id).first();
  assert.equal(user.email, null);
  assert.equal(Boolean(user.is_admin), false);
});

test('matching invitation assigns exactly one affiliate and consumes invitation', async () => {
  const ids = await db('affiliates').insert({ display_name: 'Anna', email, active: true, commission_bps: 1500, created_at: Date.now() });
  const raw = await createInvitation(Number(ids[0]));
  const agent = request.agent(app);
  const flow = await begin(agent, `?invite=${raw}`);
  assert.equal((await finish(agent, flow.state)).headers.location, '/');
  assert.ok((await db('invitations').first()).used_at);
  assert.ok((await db('affiliates').first()).user_id);
});

test('wrong-email invitation does not create or assign a customer', async () => {
  const ids = await db('affiliates').insert({ display_name: 'Lisa', email: 'lisa@example.test', active: true, commission_bps: 1500, created_at: Date.now() });
  const agent = request.agent(app);
  const flow = await begin(agent, `?invite=${await createInvitation(Number(ids[0]))}`);
  assert.equal((await finish(agent, flow.state)).status, 400);
  assert.equal((await db('users')).length, 0);
  assert.equal((await db('affiliates').first()).user_id, null);
});

test('bad state is consumed and replay cannot reach token exchange', async () => {
  const agent = request.agent(app);
  const flow = await begin(agent);
  calls = [];
  assert.equal((await finish(agent, 'wrong-state')).status, 400);
  assert.equal((await finish(agent, flow.state)).status, 400);
  assert.equal(calls.length, 0);
});

test('real signatures and nonce/audience/issuer/expiry are verified', async () => {
  for (const changes of [{ nonce: 'wrong' }, { aud: 'wrong' }, { iss: 'https://shopify.com/other-store' }, { exp: 1 }]) {
    const agent = request.agent(app);
    claimChanges = changes;
    assert.equal((await finish(agent, (await begin(agent)).state)).status, 400);
  }
  claimChanges = {}; wrongSignature = true;
  const agent = request.agent(app);
  assert.equal((await finish(agent, (await begin(agent)).state)).status, 400);
  assert.equal((await db('users')).length, 0);
});

test('public client sends PKCE and never a Basic client secret', async () => {
  config.customerClientType = 'public';
  const agent = request.agent(app);
  const flow = await begin(agent);
  assert.equal(flow.url.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(flow.url.searchParams.get('code_challenge'));
  await finish(agent, flow.state);
  const exchange = calls.find(call => call.url.endsWith('/token'))!;
  assert.ok(String(exchange.options!.body).includes('code_verifier='));
  assert.equal((exchange.options!.headers as Record<string, string>).Authorization, undefined);
  assert.ok(calls.every(call => call.options?.redirect === 'error'));
});

test('reauthentication cannot swap the logged-in customer', async () => {
  const agent = request.agent(app);
  await finish(agent, (await begin(agent)).state);
  const user = await db('users').first();
  const flow = await begin(agent, '?reauth=1');
  subject = 'other-customer';
  assert.equal((await finish(agent, flow.state)).status, 400);
  assert.equal((await db('users')).length, 1);
  assert.ok(!(await db('sessions').where('user_id', user.id).first()).data.includes('shopify_reauthenticated_at'));
});

test('Shopify sign-in cannot bypass a configured portal authenticator', async () => {
  const first = request.agent(app);
  await finish(first, (await begin(first)).state);
  const user = await db('users').first();
  await db('user_security').insert({ user_id: user.id, encrypted_totp_secret: '', totp_confirmed: true, last_totp_step: -1 });
  const next = request.agent(app);
  assert.equal((await finish(next, (await begin(next)).state)).headers.location, '/login/mfa');
  const pending = (await db('sessions')).find(row => JSON.parse(row.data).pending_user === user.id);
  assert.ok(pending);
  assert.equal(pending.user_id, null);
  assert.ok(JSON.parse(pending.data).pending_shopify_auth_time);
});
