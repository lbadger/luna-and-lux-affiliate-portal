import { randomBytes, scrypt as nodeScrypt, timingSafeEqual } from 'node:crypto';
import { Router, type Request, type Response, type NextFunction } from 'express';
import * as OTPAuth from 'otpauth';
import { db } from './db.js';
import { config } from './config.js';
import { encrypt, decrypt, fingerprint } from './crypto.js';

const scrypt = (password: string, salt: string): Promise<Buffer> => new Promise((resolve, reject) => {
  nodeScrypt(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 },
    (error, derivedKey) => error ? reject(error) : resolve(derivedKey));
});
const COOKIE = 'll_portal';
const SESSION_LIFETIME = 8 * 60 * 60 * 1000;
const MFA_LIFETIME = 5 * 60 * 1000;
const token = () => randomBytes(32).toString('hex');
const equal = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const clientIp = (req: Request) => req.ip || req.socket.remoteAddress || 'unknown';

export async function hashPassword(password: string): Promise<string> {
  if (password.length < 12 || password.length > 256) throw new Error('Use a password between 12 and 256 characters.');
  const salt = randomBytes(16).toString('hex');
  const key = await scrypt(password, salt);
  return `scrypt$32768$8$1$${salt}$${key.toString('hex')}`;
}

export async function verifyPassword(password: string, hash: string | null | undefined): Promise<boolean> {
  if (typeof password !== 'string' || password.length > 1024) return false;
  const parts = (hash || '').split('$');
  const valid = parts.length === 6 && parts[0] === 'scrypt' && parts[1] === '32768' && parts[2] === '8'
    && parts[3] === '1' && /^[a-f0-9]{32}$/.test(parts[4] || '') && /^[a-f0-9]{128}$/.test(parts[5] || '');
  // Spend the same password-work factor for unknown accounts, without accepting a dummy hash.
  const key = await scrypt(password, valid ? parts[4]! : '0'.repeat(32));
  return valid && timingSafeEqual(key, Buffer.from(parts[5]!, 'hex'));
}

function setCookie(res: Response, value: string): void {
  res.cookie(COOKIE, value, { httpOnly: true, secure: config.nodeEnv === 'production', sameSite: 'lax', path: '/', maxAge: SESSION_LIFETIME });
}

export async function rotateSession(req: Request, res: Response, userId?: number, data: Record<string, unknown> = {}): Promise<void> {
  const raw = token();
  const tokenHash = fingerprint(raw);
  const csrfToken = token();
  const now = Date.now();
  await db.transaction(async trx => {
    if (req.portalSession?.tokenHash) await trx('sessions').where('token_hash', req.portalSession.tokenHash).delete();
    await trx('sessions').insert({ token_hash: tokenHash, user_id: userId ?? null, data: JSON.stringify(data), csrf_token: csrfToken, created_at: now, expires_at: now + SESSION_LIFETIME });
  });
  req.portalSession = { tokenHash, csrfToken, data, ...(userId ? { userId } : {}) };
  req.user = userId ? await db('users').where({ id: userId, active: true }).first() : undefined;
  req.affiliate = undefined;
  res.locals.csrfToken = csrfToken;
  res.locals.user = req.user || null;
  res.locals.affiliate = null;
  setCookie(res, raw);
}

export async function saveSession(req: Request): Promise<void> {
  const changed = await db('sessions').where('token_hash', req.portalSession.tokenHash)
    .where('expires_at', '>', Date.now()).update({ data: JSON.stringify(req.portalSession.data) });
  if (!changed) throw new Error('The session expired. Sign in again.');
}

export async function destroySession(req: Request, res: Response): Promise<void> {
  if (req.portalSession?.tokenHash) await db('sessions').where('token_hash', req.portalSession.tokenHash).delete();
  res.clearCookie(COOKIE, { httpOnly: true, secure: config.nodeEnv === 'production', sameSite: 'lax', path: '/' });
  req.user = undefined;
  req.affiliate = undefined;
  req.portalSession = { tokenHash: '', csrfToken: '', data: {} };
}

export async function sessionMiddleware(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const cookies = (req.headers.cookie || '').split(';').map(part => part.trim()).filter(part => part.startsWith(`${COOKIE}=`));
    const raw = cookies.length === 1 ? cookies[0]!.slice(COOKIE.length + 1) : '';
    const session = /^[a-f0-9]{64}$/.test(raw) ? await db('sessions').where('token_hash', fingerprint(raw)).where('expires_at', '>', Date.now()).first() : undefined;
    if (!session) await rotateSession(req, res);
    else {
      let data: Record<string, unknown> = {};
      try { const parsed: unknown = JSON.parse(session.data); if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed as Record<string, unknown>; } catch { /* fail closed to an empty session */ }
      req.portalSession = { tokenHash: session.token_hash, csrfToken: session.csrf_token, data,
        ...(session.user_id ? { userId: Number(session.user_id) } : {}) };
      if (session.user_id) {
        req.user = await db('users').where({ id: session.user_id, active: true }).first();
        if (!req.user) await rotateSession(req, res);
      }
    }
    if (req.user) req.affiliate = await db('affiliates').where({ user_id: req.user.id, active: true }).first();
    Object.assign(res.locals, { csrfToken: req.portalSession.csrfToken, user: req.user || null,
      affiliate: req.affiliate || null, shopifyLoginEnabled: config.customerLoginEnabled, currentPath: req.path, error: null, success: null });
    next();
  } catch (error) { next(error); }
}

export function csrfProtection(req: Request, res: Response, next: NextFunction): void {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const provided: unknown = req.body?._csrf ?? req.headers['x-csrf-token'];
  const origin = req.headers.origin;
  if ((origin && origin !== new URL(config.publicUrl).origin) || typeof provided !== 'string'
      || !/^[a-f0-9]{64}$/.test(provided) || !equal(provided, req.portalSession.csrfToken)) {
    res.status(403).send('This form expired or could not be verified. Reload the page and try again.');
    return;
  }
  next();
}

/** true means blocked. Identifiers are HMAC-hashed before they reach the database. */
export async function rateLimit(key: string, limit: number, windowMs: number): Promise<boolean> {
  const hashed = fingerprint(`limit:${key}`);
  return db.transaction(async trx => {
    const now = Date.now();
    await trx('rate_limits').insert({ key: hashed, count: 0, window_start: now }).onConflict('key').ignore();
    const row = await trx('rate_limits').where('key', hashed).forUpdate().first();
    const expired = now - Number(row.window_start) >= windowMs;
    const count = expired ? 1 : Number(row.count) + 1;
    await trx('rate_limits').where('key', hashed).update({ count, window_start: expired ? now : row.window_start });
    return count > limit;
  });
}

export async function audit(actorId: number | null | undefined, event: string, objectId = '', detail = ''): Promise<void> {
  await db('audit_events').insert({ actor_id: actorId ?? null, event, object_id: String(objectId).slice(0, 100), detail: detail.slice(0, 500), created_at: Date.now() });
}

export function requireUser(req: Request, res: Response, next: NextFunction): void {
  if (!req.user) { res.redirect('/login'); return; }
  next();
}

async function ensureMfa(req: Request, res: Response, required: boolean): Promise<boolean> {
  const security = await db('user_security').where('user_id', req.user!.id).first();
  if (!security?.totp_confirmed) {
    if (required) { res.redirect('/security'); return false; }
    return true;
  }
  if (req.portalSession.data.mfa_verified === true) return true;
  const userId = req.user!.id;
  await rotateSession(req, res, undefined, { pending_user: userId, pending_since: Date.now() });
  res.redirect('/login/mfa');
  return false;
}

export async function requireAffiliate(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (!req.user) { res.redirect('/login'); return; }
  if (req.user.is_admin) { res.redirect('/manage'); return; }
  req.affiliate = await db('affiliates').where({ user_id: req.user.id, active: true }).first();
  if (!req.affiliate) { res.redirect('/application'); return; }
  if (!(await ensureMfa(req, res, false))) return;
  res.locals.affiliate = req.affiliate;
  next();
}

export async function requireAdmin(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (!req.user) { res.redirect('/login'); return; }
  if (!req.user.is_admin) { res.status(403).send('Administrator access required.'); return; }
  if (!(await ensureMfa(req, res, true))) return;
  next();
}

export async function authorizeSensitiveChange(req: Request, password: string): Promise<boolean> {
  if (!req.user?.active) return false;
  const security = await db('user_security').where('user_id', req.user.id).first();
  if (security?.totp_confirmed && req.portalSession.data.mfa_verified !== true) return false;
  if (req.user.password_hash) return verifyPassword(password, req.user.password_hash);
  const identity = await db('customer_identities').where('user_id', req.user.id).first();
  const verifiedAt = Number(req.portalSession.data.shopify_reauthenticated_at || 0);
  return Boolean(identity && verifiedAt <= Date.now() && Date.now() - verifiedAt <= MFA_LIFETIME
    && req.portalSession.userId === req.user.id);
}

export async function createInvitation(affiliateId: number, actorId?: number): Promise<string> {
  const raw = token();
  await db.transaction(async trx => {
    const affiliate = await trx('affiliates').where('id', affiliateId).forUpdate().first();
    if (!affiliate?.active || !affiliate.email || affiliate.user_id) throw new Error('An active, unclaimed affiliate with an email is required.');
    await trx('invitations').where({ affiliate_id: affiliateId }).whereNull('used_at').update({ used_at: Date.now() });
    await trx('invitations').insert({ affiliate_id: affiliateId, token_hash: fingerprint(`invite:${raw}`), expires_at: Date.now() + 48 * 60 * 60 * 1000 });
    await trx('audit_events').insert({ actor_id: actorId ?? null, event: 'invite_created', object_id: String(affiliateId), detail: '', created_at: Date.now() });
  });
  return raw;
}

export async function checkTotp(userId: number, code: string): Promise<boolean> {
  if (!/^\d{6}$/.test(code)) return false;
  return db.transaction(async trx => {
    const row = await trx('user_security').where('user_id', userId).forUpdate().first();
    if (!row?.encrypted_totp_secret) return false;
    const secret = decrypt<{ secret: string }>(row.encrypted_totp_secret).secret;
    const totp = new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secret), digits: 6, period: 30, algorithm: 'SHA1' });
    const now = Date.now();
    const delta = totp.validate({ token: code, timestamp: now, window: 1 });
    if (delta === null) return false;
    const step = Math.floor(now / 30000) + delta;
    if (step <= Number(row.last_totp_step)) return false;
    await trx('user_security').where('user_id', userId).update({ last_totp_step: step });
    return true;
  });
}

function destination(user: { is_admin: boolean | number }, affiliate?: unknown): string {
  return user.is_admin ? '/manage' : affiliate ? '/' : '/apply';
}

export const authRouter = Router();

authRouter.get('/login', (req, res) => {
  if (req.user) { res.redirect(destination(req.user, req.affiliate)); return; }
  res.render('login', { values: {} });
});

authRouter.post('/login', async (req, res) => {
  const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase().slice(0, 254) : '';
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  if (await rateLimit(`login:${clientIp(req)}:${email}`, 10, 15 * 60000) || await rateLimit(`login-ip:${clientIp(req)}`, 100, 15 * 60000)) {
    res.status(429).render('login', { error: 'Too many attempts. Please try again in 15 minutes.', values: { email } }); return;
  }
  const user = email ? await db('users').where({ email, active: true }).first() : undefined;
  const correct = await verifyPassword(password, user?.password_hash);
  const affiliate = user ? await db('affiliates').where({ user_id: user.id, active: true }).first() : undefined;
  if (!correct || !user || (!user.is_admin && !affiliate)) {
    res.status(400).render('login', { error: 'The email or password was not recognized.', values: { email } }); return;
  }
  const security = await db('user_security').where({ user_id: user.id, totp_confirmed: true }).first();
  if (security) {
    await rotateSession(req, res, undefined, { pending_user: user.id, pending_since: Date.now() });
    res.redirect('/login/mfa'); return;
  }
  await rotateSession(req, res, Number(user.id));
  await audit(user.id, 'local_login');
  res.redirect(destination(user, affiliate));
});

authRouter.get('/login/mfa', (req, res) => {
  if (!req.portalSession.data.pending_user || Date.now() - Number(req.portalSession.data.pending_since) > MFA_LIFETIME) { res.redirect('/login'); return; }
  res.render('mfa');
});

authRouter.post('/login/mfa', async (req, res) => {
  const data = req.portalSession.data;
  const userId = Number(data.pending_user || 0);
  if (!userId || Date.now() - Number(data.pending_since || 0) > MFA_LIFETIME) { await rotateSession(req, res); res.redirect('/login'); return; }
  const user = await db('users').where({ id: userId, active: true }).first();
  const code = typeof req.body.code === 'string' ? req.body.code : '';
  if (await rateLimit(`mfa:${userId}`, 8, 15 * 60000) || !user || !(await checkTotp(userId, code))) {
    res.status(400).render('mfa', { error: 'Use a fresh valid authenticator code, or try again later.' }); return;
  }
  const nextData: Record<string, unknown> = { mfa_verified: true };
  if (data.pending_shopify_auth_time) nextData.shopify_reauthenticated_at = data.pending_shopify_auth_time;
  const profile = data.pending_shopify_return_to_profile === true;
  await rotateSession(req, res, userId, nextData);
  await audit(userId, 'mfa_login');
  const affiliate = await db('affiliates').where({ user_id: userId, active: true }).first();
  res.redirect(profile ? '/profile' : destination(user, affiliate));
});

authRouter.post('/logout', async (req, res) => { await destroySession(req, res); res.redirect('/login'); });

async function invitationFor(raw: string) {
  if (!/^[a-f0-9]{64}$/.test(raw)) return undefined;
  const invitation = await db('invitations').where('token_hash', fingerprint(`invite:${raw}`)).whereNull('used_at').where('expires_at', '>', Date.now()).first();
  if (!invitation) return undefined;
  const affiliate = await db('affiliates').where({ id: invitation.affiliate_id, active: true }).whereNull('user_id').first();
  return affiliate ? { invitation, affiliate } : undefined;
}

authRouter.get('/join/:token', async (req, res) => {
  const raw = String(req.params.token);
  const match = await invitationFor(raw);
  res.status(match ? 200 : 410).render('join', { invalid: !match, token: raw, affiliate: match?.affiliate, values: {} });
});

authRouter.post('/join/:token', async (req, res) => {
  const raw = String(req.params.token);
  const match = await invitationFor(raw);
  if (!match) { res.status(410).render('join', { invalid: true, token: raw, affiliate: undefined, values: {} }); return; }
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  let error = '';
  if (await rateLimit(`join:${clientIp(req)}`, 15, 15 * 60000)) error = 'Too many attempts. Please try again later.';
  else if (password.length < 12 || password.length > 256 || password !== req.body.passwordConfirm) error = 'Use matching passwords between 12 and 256 characters.';
  if (error) { res.status(400).render('join', { invalid: false, error, token: raw, affiliate: match.affiliate, values: {} }); return; }
  const passwordHash = await hashPassword(password);
  let userId = 0;
  try {
    await db.transaction(async trx => {
      const affiliate = await trx('affiliates').where('id', match.affiliate.id).forUpdate().first();
      const invitation = await trx('invitations').where('id', match.invitation.id).forUpdate().first();
      if (!affiliate.active || affiliate.user_id || invitation.used_at || Number(invitation.expires_at) <= Date.now()) throw new Error('This invitation is no longer available.');
      const email = String(affiliate.email).trim().toLowerCase();
      if (await trx('users').where('email', email).first()) throw new Error('This email already has a portal account. Contact Luna & Lux to link it.');
      const result = await trx('users').insert({ email, password_hash: passwordHash, full_name: affiliate.display_name, is_admin: false, active: true, created_at: Date.now() });
      userId = Number(result[0]);
      await trx('affiliates').where('id', affiliate.id).update({ user_id: userId });
      await trx('invitations').where('id', invitation.id).update({ used_at: Date.now() });
      await trx('audit_events').insert({ actor_id: userId, event: 'invitation_accepted', object_id: String(affiliate.id), detail: '', created_at: Date.now() });
    });
  } catch {
    res.status(400).render('join', { invalid: false, error: 'This invitation or email cannot be used. Contact Luna & Lux for help.', token: raw, affiliate: match.affiliate, values: {} }); return;
  }
  await rotateSession(req, res, userId);
  res.redirect('/');
});

authRouter.get('/security', requireUser, async (req, res) => {
  const security = await db('user_security').where('user_id', req.user!.id).first();
  const secret = security?.encrypted_totp_secret && !security.totp_confirmed ? decrypt<{ secret: string }>(security.encrypted_totp_secret).secret : '';
  const provisionUri = secret ? new OTPAuth.TOTP({ issuer: 'Luna & Lux', label: req.user!.email || req.user!.full_name,
    secret: OTPAuth.Secret.fromBase32(secret), digits: 6, period: 30 }).toString() : '';
  res.render('security', { enabled: Boolean(security?.totp_confirmed), secret, provisionUri });
});

authRouter.post('/security', requireUser, async (req, res) => {
  const user = req.user!;
  const security = await db('user_security').where('user_id', user.id).first();
  if (security?.totp_confirmed) { res.redirect('/security'); return; }
  if (await rateLimit(`security:${user.id}`, 10, 15 * 60000)) { res.status(429).send('Too many attempts. Try again later.'); return; }
  if (req.body.action === 'start') {
    if (!(await authorizeSensitiveChange(req, String(req.body.password || '')))) { res.status(400).render('security', { error: 'Confirm your current password or verify your Shopify session before setting up an authenticator.', enabled: false, secret: '', provisionUri: '' }); return; }
    const secret = new OTPAuth.Secret({ size: 20 }).base32;
    const values = { encrypted_totp_secret: encrypt({ secret }), totp_confirmed: false, last_totp_step: -1 };
    await db('user_security').insert({ user_id: user.id, ...values }).onConflict('user_id').merge(values);
    res.redirect('/security'); return;
  }
  if (req.body.action === 'enable' && await checkTotp(user.id, String(req.body.code || ''))) {
    await db('user_security').where('user_id', user.id).update({ totp_confirmed: true });
    req.portalSession.data.mfa_verified = true;
    await saveSession(req);
    await audit(user.id, 'mfa_enabled');
    res.redirect(user.is_admin ? '/manage' : '/'); return;
  }
  res.status(400).render('security', { error: 'Enter a fresh valid authenticator code. Return to security setup if needed.', enabled: false, secret: '', provisionUri: '' });
});
