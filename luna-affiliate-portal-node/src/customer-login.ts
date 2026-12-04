import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { createLocalJWKSet, decodeProtectedHeader, jwtVerify, type JWTPayload, type JSONWebKeySet } from 'jose';
import { db } from './db.js';
import { config } from './config.js';
import { fingerprint } from './crypto.js';
import { audit, rateLimit, rotateSession } from './auth.js';

const CHALLENGE = 'shopify_challenge';
const random = () => randomBytes(32).toString('base64url');
const safeEqual = (a: string, b: string) => Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
export const IDENTITY_QUERY = 'query AffiliateLoginIdentity { customer { id emailAddress { emailAddress } } }';
type Discovery = { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string; graphql_api: string; algorithms: string[] };
type Challenge = { state: string; nonce: string; verifier: string; started: number; reauth: boolean; userId: number | null; invitationHash?: string; clientId: string; callback: string; discovery: Discovery };
class CustomerLoginError extends Error {}

function endpoint(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2048) throw new CustomerLoginError('Invalid endpoint.');
  const url = new URL(value);
  const hosts = new Set([config.customerAccountDomain, ...config.customerAllowedEndpointHosts]);
  if (url.protocol !== 'https:' || !hosts.has(url.hostname) || url.username || url.password || url.hash || (url.port && url.port !== '443')) throw new CustomerLoginError('Untrusted endpoint.');
  return value;
}

function configured(): void {
  if (!/^[a-z0-9][a-z0-9.-]+[a-z0-9]$/.test(config.customerAccountDomain) || !config.customerClientId
    || !['public', 'confidential'].includes(config.customerClientType)
    || (config.customerClientType === 'confidential' && !config.customerClientSecret)) throw new CustomerLoginError('Customer login is not configured.');
  const callback = new URL(config.customerRedirectUri);
  if (callback.protocol !== 'https:' || callback.origin !== new URL(config.publicUrl).origin || callback.hash || callback.search || callback.username || callback.password) throw new CustomerLoginError('Invalid callback origin.');
}

export async function identityJSON(url: string, options: RequestInit = {}): Promise<Record<string, any>> {
  const response = await fetch(endpoint(url), { ...options, redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new CustomerLoginError('Identity service rejected the request.');
  const body = await response.text();
  if (body.length > 1024 * 1024) throw new CustomerLoginError('Oversized identity response.');
  const data: unknown = JSON.parse(body);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new CustomerLoginError('Invalid identity response.');
  return data as Record<string, any>;
}

async function discover(): Promise<Discovery> {
  const origin = `https://${config.customerAccountDomain}`;
  const auth = await identityJSON(`${origin}/.well-known/openid-configuration`);
  const api = await identityJSON(`${origin}/.well-known/customer-account-api`);
  const advertised: unknown = auth.id_token_signing_alg_values_supported || ['RS256'];
  if (!Array.isArray(advertised)) throw new CustomerLoginError('Invalid signing metadata.');
  const algorithms = advertised.filter((value): value is string => value === 'RS256' || value === 'ES256');
  const result = { issuer: endpoint(auth.issuer), authorization_endpoint: endpoint(auth.authorization_endpoint),
    token_endpoint: endpoint(auth.token_endpoint), jwks_uri: endpoint(auth.jwks_uri), graphql_api: endpoint(api.graphql_api), algorithms };
  if (!algorithms.length || result.issuer.length > 255) throw new CustomerLoginError('Unsupported identity metadata.');
  return result;
}

function failure(res: Response, status = 400): void {
  res.status(status).send('Shopify sign-in could not be completed. Return to the login page and try again, or contact Luna & Lux.');
}

async function consumeChallenge(req: Request): Promise<Challenge | undefined> {
  // Lock/consume in the database so simultaneous callback requests cannot reuse state.
  return db.transaction(async trx => {
    const row = await trx('sessions').where('token_hash', req.portalSession.tokenHash).forUpdate().first();
    if (!row || Number(row.expires_at) <= Date.now()) return undefined;
    const data = JSON.parse(row.data) as Record<string, any>;
    const challenge = data[CHALLENGE] as Challenge | undefined;
    delete data[CHALLENGE];
    await trx('sessions').where('token_hash', row.token_hash).update({ data: JSON.stringify(data) });
    req.portalSession.data = data;
    return challenge;
  });
}

async function verifyIdentity(tokens: Record<string, any>, challenge: Challenge): Promise<{ claims: JWTPayload; customerId: string; email: string }> {
  if (typeof tokens.access_token !== 'string' || !tokens.access_token || tokens.access_token.length > 32768
      || typeof tokens.id_token !== 'string' || tokens.id_token.length > 32768) throw new CustomerLoginError('Missing token.');
  const header = decodeProtectedHeader(tokens.id_token);
  if (!header.kid || !challenge.discovery.algorithms.includes(header.alg || '')) throw new CustomerLoginError('Unsupported token.');
  const jwks = await identityJSON(challenge.discovery.jwks_uri);
  const { payload } = await jwtVerify(tokens.id_token, createLocalJWKSet(jwks as JSONWebKeySet), {
    algorithms: challenge.discovery.algorithms, audience: config.customerClientId, issuer: challenge.discovery.issuer,
    clockTolerance: 30, requiredClaims: ['exp', 'iat', 'sub', 'iss', 'aud', 'nonce'],
  });
  if (typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 255 || typeof payload.nonce !== 'string'
    || !safeEqual(payload.nonce, challenge.nonce) || (payload.azp && payload.azp !== config.customerClientId)
    || (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== config.customerClientId)) throw new CustomerLoginError('Identity claim mismatch.');
  if (payload.at_hash !== undefined) {
    const expected = createHash('sha256').update(tokens.access_token).digest().subarray(0, 16).toString('base64url');
    if (typeof payload.at_hash !== 'string' || !safeEqual(expected, payload.at_hash)) throw new CustomerLoginError('Token binding failed.');
  }
  const result = await identityJSON(challenge.discovery.graphql_api, { method: 'POST', headers: { Authorization: tokens.access_token, 'Content-Type': 'application/json' }, body: JSON.stringify({ query: IDENTITY_QUERY, operationName: 'AffiliateLoginIdentity' }) });
  const customer = result.data?.customer;
  if (result.errors || !customer || typeof customer.id !== 'string' || !/^gid:\/\/shopify\/Customer\/\d+$/.test(customer.id)) throw new CustomerLoginError('Customer identity unavailable.');
  const email = typeof customer.emailAddress?.emailAddress === 'string' ? customer.emailAddress.emailAddress.trim().toLowerCase() : '';
  if (email && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) throw new CustomerLoginError('Invalid customer email.');
  return { claims: payload, customerId: customer.id, email };
}

async function resolveIdentity(claims: JWTPayload, customerId: string, email: string, challenge: Challenge): Promise<number> {
  return db.transaction(async trx => {
    let invitation: any;
    let affiliate: any;
    if (challenge.invitationHash) {
      const candidate = await trx('invitations').where('token_hash', challenge.invitationHash).first();
      if (!candidate) throw new CustomerLoginError('Invitation missing.');
      affiliate = await trx('affiliates').where('id', candidate.affiliate_id).forUpdate().first();
      invitation = await trx('invitations').where('id', candidate.id).forUpdate().first();
      if (!affiliate?.active || affiliate.user_id || invitation.used_at || Number(invitation.expires_at) <= Date.now()
        || !email || email.toLowerCase() !== String(affiliate.email).trim().toLowerCase()) throw new CustomerLoginError('Invitation mismatch.');
    }
    const identity = await trx('customer_identities').where({ issuer: claims.iss, subject: claims.sub }).forUpdate().first();
    let user: any;
    if (identity) {
      user = await trx('users').where('id', identity.user_id).forUpdate().first();
      if (!user?.active || user.is_admin || identity.customer_id !== customerId || (challenge.userId && Number(user.id) !== challenge.userId)) throw new CustomerLoginError('Identity unavailable.');
      await trx('customer_identities').where('id', identity.id).update({ email });
    } else {
      if (challenge.reauth || challenge.userId) throw new CustomerLoginError('Reauthentication identity mismatch.');
      // Never claim an existing local account by a mutable email address.
      const collision = email ? await trx('users').where('email', email).first() : undefined;
      const ids = await trx('users').insert({ email: email && !collision ? email : null, password_hash: null, full_name: 'Shopify customer', is_admin: false, active: true, created_at: Date.now() });
      user = { id: Number(ids[0]), active: true, is_admin: false };
      await trx('customer_identities').insert({ user_id: user.id, issuer: claims.iss, subject: claims.sub, customer_id: customerId, email });
    }
    if (invitation) {
      if (await trx('affiliates').where('user_id', user.id).first()) throw new CustomerLoginError('Customer already assigned.');
      await trx('affiliates').where('id', affiliate.id).update({ user_id: user.id });
      await trx('invitations').where('id', invitation.id).update({ used_at: Date.now() });
      await trx('audit_events').insert({ actor_id: user.id, event: 'shopify_invitation_accepted', object_id: String(affiliate.id), detail: '', created_at: Date.now() });
    }
    return Number(user.id);
  });
}

export const customerLoginRouter = Router();
customerLoginRouter.get('/login/shopify', async (req, res) => {
  if (!config.customerLoginEnabled) { res.sendStatus(404); return; }
  if (req.user?.is_admin) { res.status(403).send('Administrators use the separate administrator sign-in.'); return; }
  if (await rateLimit(`shopify-start:${req.ip}`, 30, 15 * 60000)) { failure(res, 429); return; }
  try {
    configured();
    const reauth = req.query.reauth === '1';
    if (reauth && (!req.user || !(await db('customer_identities').where('user_id', req.user.id).first()))) { failure(res, 403); return; }
    const discovery = await discover();
    const challenge: Challenge = { state: random(), nonce: random(), verifier: random(), started: Date.now(), reauth,
      userId: req.user?.id ?? null, clientId: config.customerClientId, callback: config.customerRedirectUri, discovery };
    if (req.query.invite) {
      if (reauth || typeof req.query.invite !== 'string' || !/^[a-f0-9]{64}$/.test(req.query.invite)) throw new CustomerLoginError('Invalid invitation.');
      challenge.invitationHash = fingerprint(`invite:${req.query.invite}`);
    }
    const oldData = req.portalSession.data;
    await rotateSession(req, res, req.user?.id, { ...oldData, [CHALLENGE]: challenge });
    const target = new URL(discovery.authorization_endpoint);
    const params: Record<string, string> = { scope: 'openid email customer-account-api:full', client_id: config.customerClientId,
      response_type: 'code', redirect_uri: config.customerRedirectUri, state: challenge.state, nonce: challenge.nonce };
    if (config.customerClientType === 'public') Object.assign(params, { code_challenge_method: 'S256', code_challenge: createHash('sha256').update(challenge.verifier).digest('base64url') });
    for (const [key, value] of Object.entries(params)) target.searchParams.set(key, value);
    res.redirect(target.toString());
  } catch { failure(res, 503); }
});

customerLoginRouter.get('/login/shopify/callback', async (req, res) => {
  if (!config.customerLoginEnabled) { res.sendStatus(404); return; }
  try {
    const challenge = await consumeChallenge(req);
    if (await rateLimit(`shopify-callback:${req.ip}`, 40, 15 * 60000)) { failure(res, 429); return; }
    if (!challenge || typeof req.query.state !== 'string' || !safeEqual(req.query.state, challenge.state)
      || req.query.error || Date.now() - challenge.started > 600000 || Date.now() < challenge.started
      || typeof req.query.code !== 'string' || !req.query.code || req.query.code.length > 4096
      || challenge.userId !== (req.user?.id ?? null)) throw new CustomerLoginError('Invalid authorization transaction.');
    configured();
    if (challenge.clientId !== config.customerClientId || challenge.callback !== config.customerRedirectUri) throw new CustomerLoginError('Client changed.');
    const form = new URLSearchParams({ grant_type: 'authorization_code', client_id: config.customerClientId, redirect_uri: config.customerRedirectUri, code: req.query.code });
    const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded' };
    if (config.customerClientType === 'public') form.set('code_verifier', challenge.verifier);
    else headers.Authorization = `Basic ${Buffer.from(`${config.customerClientId}:${config.customerClientSecret}`).toString('base64')}`;
    const tokens = await identityJSON(challenge.discovery.token_endpoint, { method: 'POST', headers, body: form.toString() });
    const identity = await verifyIdentity(tokens, challenge);
    const userId = await resolveIdentity(identity.claims, identity.customerId, identity.email, challenge);
    const security = await db('user_security').where({ user_id: userId, totp_confirmed: true }).first();
    const preserveMfa = challenge.reauth && req.portalSession.data.mfa_verified === true;
    if (security && !preserveMfa) {
      await rotateSession(req, res, undefined, { pending_user: userId, pending_since: Date.now(), pending_shopify_auth_time: Date.now(), pending_shopify_return_to_profile: challenge.reauth });
      res.redirect('/login/mfa'); return;
    }
    const data: Record<string, unknown> = {};
    if (preserveMfa) data.mfa_verified = true;
    if (challenge.reauth) data.shopify_reauthenticated_at = Date.now();
    await rotateSession(req, res, userId, data);
    await audit(userId, 'shopify_customer_login');
    const affiliate = await db('affiliates').where({ user_id: userId, active: true }).first();
    res.redirect(challenge.reauth ? '/profile' : affiliate ? '/' : '/apply');
  } catch { failure(res); }
});
