import { Router, type Request } from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { db } from './db.js';
import { config } from './config.js';
import { decrypt, fingerprint } from './crypto.js';
import { requireAdmin, rateLimit, verifyPassword, createInvitation } from './auth.js';
import { balance, recordPayout, LedgerError } from './commission.js';
import { createPasswordReset, PasswordResetError } from './password-reset.js';

export const adminRouter = Router();
adminRouter.use('/manage', requireAdmin);

export class AdminInputError extends Error {}
const text = (v: unknown, max = 150) => typeof v === 'string' ? v.trim().slice(0, max) : '';
const checked = (v: unknown) => v === 'on' || v === 'true' || v === '1';
const pageNumber = (v: unknown) => Math.max(1, Math.min(100000, Number.parseInt(String(v || '1'), 10) || 1));
export function commissionBps(value: unknown): number {
  const raw = text(value, 10);
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(raw)) throw new AdminInputError('Enter a commission rate between 0 and 100%.');
  const [whole, fraction = ''] = raw.split('.');
  const result = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (result > 10000) throw new AdminInputError('The commission rate cannot exceed 100%.');
  return result;
}
export function validEmail(value: unknown, optional = false): string {
  const result = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (optional && !result) return '';
  if (result.length > 150 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(result)) throw new AdminInputError('Enter a valid email address of no more than 150 characters.');
  return result;
}
export function validCode(value: unknown): string {
  const result = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (!/^[A-Z0-9_-]{2,40}$/.test(result)) throw new AdminInputError('Use 2–40 letters, numbers, hyphens, or underscores for the code.');
  return result;
}
export function isDuplicate(error: unknown): boolean {
  const code = (error as any)?.code;
  return code === 'STORE_DUPLICATE';
}
export const searchPattern = (query: string) => `%${query.toLowerCase().replace(/[!%_]/g, '!$&')}%`;

function matchingAffiliates(query: string) {
  return db('affiliates').modify(builder => {
    if (!query) return;
    const needle = searchPattern(query);
    builder.where(function () {
      this.whereSearch(['display_name', needle]).orWhereSearch(['email', needle])
        .orWhereIn('id', db('affiliate_codes').select('affiliate_id').whereSearch(['code', needle]));
    });
  });
}
async function codesFor(affiliateId: number): Promise<string[]> {
  const rows = await db('affiliate_codes').where({ affiliate_id: affiliateId }).orderBy('code').select('code');
  return rows.map(row => row.code);
}
async function enriched(row: any) {
  const [summary, codes, orderCount] = await Promise.all([
    balance(Number(row.id)), codesFor(Number(row.id)),
    db('orders').where({ affiliate_id: row.id, test: false }).count('* as n').first(),
  ]);
  return { ...row, summary, codes, order_count: Number(orderCount?.n || 0) };
}
function payoutMethod(row: any) {
  const profile: Record<string, string> = row.encrypted_profile ? decrypt(row.encrypted_profile) : {};
  const method = profile.payout_method || '';
  const destination = ['paypal', 'venmo'].includes(method) ? profile[method] || '' : '';
  return { method, destination, ready: Boolean(destination) };
}
function getAffiliate(id: unknown) {
  return db('affiliates').where({ id: Number(id) }).first();
}
function signReview(affiliate: any, amount: number) {
  const payload = Buffer.from(JSON.stringify({ affiliate: Number(affiliate.id), amount, destination: fingerprint(affiliate.encrypted_profile || ''), expires: Date.now() + 30 * 60_000 })).toString('base64url');
  return payload + '.' + createHmac('sha256', config.sessionSecret).update(payload).digest('base64url');
}
function readReview(token: unknown) {
  if (typeof token !== 'string' || token.length > 1500) throw new AdminInputError('Payout review expired. Refresh and verify the amount and destination again.');
  const [payload, mac, extra] = token.split('.');
  if (!payload || !mac || extra) throw new AdminInputError('Invalid payout review. Refresh this page.');
  const expected = createHmac('sha256', config.sessionSecret).update(payload).digest();
  const actual = Buffer.from(mac, 'base64url');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new AdminInputError('Invalid payout review. Refresh this page.');
  try {
    const value = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (!Number.isSafeInteger(value.affiliate) || !Number.isSafeInteger(value.amount) || typeof value.destination !== 'string' || value.expires < Date.now() || !Number.isFinite(value.expires)) throw new Error();
    return value as { affiliate: number; amount: number; destination: string; expires: number };
  } catch { throw new AdminInputError('Payout review expired. Refresh and verify the amount and destination again.'); }
}

async function overviewContext(values: any = {}, error: string | null = null, success: string | null = null) {
  const affiliates = await Promise.all((await db('affiliates').orderBy('display_name')).map(enriched));
  const totals = affiliates.reduce((sum, affiliate) => {
    for (const key of ['earned_cents', 'pending_cents', 'available_cents', 'paid_cents'] as const) sum[key] += affiliate.summary[key];
    return sum;
  }, { earned_cents: 0, pending_cents: 0, available_cents: 0, paid_cents: 0 });
  const count = await db('applications').where({ status: 'pending' }).count('* as n').first();
  const labels: Record<string, string> = { shopify_last_success: 'Last successful sync', shopify_last_error: 'Connection message', shopify_history_warning: 'Order history access', shopify_disabled: 'Connection disabled', worker_heartbeat: 'Worker last seen' };
  const syncState = (await db('sync_state').whereIn('key', Object.keys(labels))).filter(r => r.value).map(r => ({ ...r, label: labels[r.key] }));
  const reviewOrders = await db('orders').leftJoin('affiliates', 'affiliates.id', 'orders.affiliate_id').whereNot('orders.review_reason', '').where('orders.test', false).select('orders.*', 'affiliates.display_name as affiliate_name').orderBy('orders.created_at', 'desc').limit(25);
  const recentEvents = await db('audit_events').leftJoin('users', 'users.id', 'audit_events.actor_id').select('audit_events.*', 'users.full_name as actor_name').orderBy('audit_events.created_at', 'desc').limit(20);
  return { affiliates, totals, pendingApplicationCount: Number(count?.n || 0), reviewOrders, syncState, recentEvents, values, error, success };
}

adminRouter.get('/manage', async (_req, res) => res.render('admin-overview', await overviewContext()));
adminRouter.post('/manage', async (req, res) => {
  if (req.body.action === 'sync') {
    await db('sync_state').insert({ key: 'sync_requested', value: '1', updated_at: Date.now() }).onConflict('key').merge();
    return res.render('admin-overview', await overviewContext({}, null, 'Shopify sync queued for the background worker.'));
  }
  try {
    if (req.body.action !== 'create') throw new AdminInputError('Choose a supported admin action.');
    const displayName = text(req.body.display_name, 100);
    if (!displayName) throw new AdminInputError('Enter an affiliate name.');
    const email = validEmail(req.body.email, true), code = validCode(req.body.code), rate = commissionBps(req.body.commission_percent || '15');
    if (!checked(req.body.shopify_code_confirmed)) throw new AdminInputError('Confirm that the matching 10% discount code is ready in Shopify.');
    const affiliateId = await db.transaction(async trx => {
      if (await trx('affiliate_codes').where({ code }).first()) throw new AdminInputError('That code is already assigned to an affiliate.');
      if (email && await trx('affiliates').where({ email }).first()) throw new AdminInputError('That email is already assigned to an affiliate.');
      const result = await trx('affiliates').insert({ display_name: displayName, email, active: checked(req.body.active), commission_bps: rate, encrypted_profile: '', created_at: Date.now() });
      const id = Number(result[0]);
      await trx('affiliate_codes').insert({ affiliate_id: id, code });
      await trx('audit_events').insert({ actor_id: req.user!.id, event: 'affiliate_created', object_id: String(id), detail: '', created_at: Date.now() });
      return id;
    });
    return res.redirect(`/manage/affiliates/${affiliateId}`);
  } catch (error) {
    if (!(error instanceof AdminInputError) && !(error instanceof PasswordResetError) && !isDuplicate(error)) throw error;
    return res.status(400).render('admin-overview', await overviewContext(req.body, error instanceof AdminInputError ? error.message : 'That code or email is already assigned.'));
  }
});

adminRouter.get('/manage/affiliates', async (req, res) => {
  const q = text(req.query.q, 100), statusFilter = ['active', 'inactive', 'not_enrolled'].includes(String(req.query.status)) ? String(req.query.status) : 'all';
  const query = matchingAffiliates(q).modify(builder => {
    if (statusFilter === 'active') builder.where('active', true);
    if (statusFilter === 'inactive') builder.where('active', false);
    if (statusFilter === 'not_enrolled') builder.whereNull('user_id');
  });
  const total = Number((await query.clone().count('* as n').first())?.n || 0), pageCount = Math.max(1, Math.ceil(total / 25)), page = Math.min(pageNumber(req.query.page), pageCount);
  const affiliates = await Promise.all((await query.orderBy('display_name').limit(25).offset((page - 1) * 25)).map(enriched));
  const [all, active, notEnrolled] = await Promise.all([db('affiliates').count('* as n').first(), db('affiliates').where('active', true).count('* as n').first(), db('affiliates').whereNull('user_id').count('* as n').first()]);
  res.render('admin-affiliates', { affiliates, counts: { total: Number(all?.n || 0), active: Number(active?.n || 0), not_enrolled: Number(notEnrolled?.n || 0) }, q, statusFilter, page, pageCount, total });
});

async function affiliateContext(affiliate: any, extras: any = {}) {
  const codes = await codesFor(Number(affiliate.id)), summary = await balance(Number(affiliate.id));
  const profile = affiliate.encrypted_profile ? decrypt(affiliate.encrypted_profile) : {};
  const orders = await db('orders').where({ affiliate_id: affiliate.id }).orderBy('created_at', 'desc').limit(25);
  const payouts = await db('payouts').where({ affiliate_id: affiliate.id }).orderBy('paid_at', 'desc').limit(50);
  return { affiliate, codes, summary, profile, orders, payouts, values: { display_name: affiliate.display_name, email: affiliate.email, commission_percent: affiliate.commission_bps / 100, active: Boolean(affiliate.active) }, inviteUrl: null, resetUrl: null, error: null, success: null, ...extras };
}
adminRouter.get('/manage/affiliates/:id', async (req, res) => {
  const affiliate = await getAffiliate(req.params.id);
  if (!affiliate) return res.status(404).send('Affiliate not found.');
  res.render('admin-affiliate', await affiliateContext(affiliate));
});
adminRouter.post('/manage/affiliates/:id', async (req, res) => {
  let affiliate = await getAffiliate(req.params.id);
  if (!affiliate) return res.status(404).send('Affiliate not found.');
  try {
    if (req.body.action === 'reset-password') {
      if (await rateLimit(`admin-password-reset:${req.user!.id}`,10,3600000)) throw new AdminInputError('Too many reset requests. Try again later.');
      if (!req.user!.password_hash || !await verifyPassword(String(req.body.current_password || ''),req.user!.password_hash)) throw new AdminInputError('Your current admin password is required.');
      const token = await createPasswordReset(Number(affiliate.id),req.user!.id);
      return res.render('admin-affiliate',await affiliateContext(affiliate,{resetUrl:`${config.publicUrl}/reset-password/${token}`}));
    }
    if (req.body.action === 'invite') {
      if (!affiliate.active || !affiliate.email || affiliate.user_id) throw new AdminInputError('An active affiliate with an email and no connected account is required for an invitation.');
      const token = await createInvitation(Number(affiliate.id), req.user!.id);
      return res.render('admin-affiliate', await affiliateContext(affiliate, { inviteUrl: `${config.publicUrl}/join/${token}` }));
    }
    if (req.body.action !== 'edit') throw new AdminInputError('Choose a supported affiliate action.');
    const name = text(req.body.display_name, 100), email = validEmail(req.body.email, true), rate = commissionBps(req.body.commission_percent);
    if (!name) throw new AdminInputError('Enter an affiliate name.');
    await db.transaction(async trx => {
      const current = await trx('affiliates').where({ id: affiliate.id }).forUpdate().first();
      if (current.user_id && email !== current.email) throw new AdminInputError('A connected account email must be changed through a verified account recovery process.');
      if (email && await trx('affiliates').where({ email }).whereNot('id', current.id).first()) throw new AdminInputError('That email is already assigned to another affiliate.');
      const active = checked(req.body.active);
      await trx('affiliates').where({ id: current.id }).update({ display_name: name, email, commission_bps: rate, active });
      if (email !== current.email || !active) await trx('invitations').where({ affiliate_id: current.id }).whereNull('used_at').update({ used_at: Date.now() });
      if (current.user_id && !active) await trx('password_resets').where({user_id:current.user_id}).whereNull('used_at').update({used_at:Date.now()});
      if (current.user_id) await trx('users').where({ id: current.user_id, is_admin: false }).update({ active });
      await trx('audit_events').insert({ actor_id: req.user!.id, event: 'affiliate_updated', object_id: String(current.id), detail: '', created_at: Date.now() });
    });
    affiliate = await getAffiliate(req.params.id);
    return res.render('admin-affiliate', await affiliateContext(affiliate, { success: 'Affiliate settings saved.' }));
  } catch (error) {
    if (!(error instanceof AdminInputError) && !(error instanceof PasswordResetError) && !isDuplicate(error)) throw error;
    return res.status(400).render('admin-affiliate', await affiliateContext(affiliate, { error: error instanceof Error && !isDuplicate(error) ? error.message : 'That code or email is already in use.' }));
  }
});

function filteredPayouts(q: string, year: string) {
  return db('payouts').join('affiliates', 'affiliates.id', 'payouts.affiliate_id').leftJoin('users', 'users.id', 'payouts.recorded_by').modify(builder => {
    if (q) builder.where(function () { const needle = searchPattern(q); this.whereSearch(['affiliates.display_name', needle]).orWhereSearch(['affiliates.email', needle]).orWhereSearch(['payouts.reference', needle]).orWhereIn('affiliates.id', db('affiliate_codes').select('affiliate_id').whereSearch(['code', needle])); });
    if (year) builder.where('payouts.paid_at', '>=', Date.UTC(Number(year), 0, 1)).where('payouts.paid_at', '<', Date.UTC(Number(year) + 1, 0, 1));
  });
}
function historyFilters(req: Request) {
  const q = text(req.query.q, 100), rawYear = text(req.query.year, 4);
  const year = /^\d{4}$/.test(rawYear) && Number(rawYear) >= 2000 && Number(rawYear) <= new Date().getUTCFullYear() + 1 ? rawYear : '';
  return { q, year };
}
adminRouter.get('/manage/payouts', async (req, res) => {
  const { q, year } = historyFilters(req), queue: any[] = [], pending: any[] = [];
  const totals = { ready_cents: 0, available_cents: 0, pending_cents: 0, paid_cents: 0 };
  for (const row of await matchingAffiliates(q).orderBy('display_name')) {
    const summary = await balance(Number(row.id)), payment = payoutMethod(row), canPay = Boolean(row.active) && payment.ready && summary.available_cents > 0;
    const hasDemoOrders = Boolean(await db('orders').where({affiliate_id:row.id,demo:true}).first('id'));
    const affiliate = { ...row, hasDemoOrders, summary, payment, can_pay: canPay, next_release: null as number | null };
    totals.available_cents += summary.available_cents; totals.pending_cents += summary.pending_cents; totals.paid_cents += summary.paid_cents;
    if (canPay && !hasDemoOrders) totals.ready_cents += summary.available_cents;
    if (summary.available_cents !== 0) queue.push(affiliate);
    if (summary.pending_cents > 0) {
      const next = await db('commission_entries').join('orders', 'orders.id', 'commission_entries.order_id').where('commission_entries.affiliate_id', row.id).whereNull('commission_entries.payout_id').where('commission_entries.amount_cents', '>', 0).where('commission_entries.available_at', '>', Date.now()).where('orders.review_reason', '').min('commission_entries.available_at as n').first();
      affiliate.next_release = next?.n ? Number(next.n) : null; pending.push(affiliate);
    }
  }
  queue.sort((a, b) => b.summary.available_cents - a.summary.available_cents);
  const query = filteredPayouts(q, year), total = Number((await query.clone().count('payouts.id as n').first())?.n || 0), pageCount = Math.max(1, Math.ceil(total / 25)), page = Math.min(pageNumber(req.query.page), pageCount);
  const history = await query.clone().select('payouts.*', 'affiliates.display_name as affiliate_name', 'users.full_name as recorded_by_name').orderBy('payouts.paid_at', 'desc').limit(25).offset((page - 1) * 25);
  const paidInFilter = Number((await query.sum('payouts.amount_cents as n').first())?.n || 0);
  res.render('admin-payouts', { queue, pending, totals, history, q, year, page, pageCount, total, paidInFilter });
});

const csvCell = (value: unknown) => {
  let result = String(value ?? '');
  if (/^[=+\-@\t\r\n]/.test(result)) result = "'" + result;
  return '"' + result.replaceAll('"', '""') + '"';
};
adminRouter.get('/manage/payouts/export', async (req, res) => {
  if (await rateLimit(`payout-export:${req.user!.id}`, 20, 15 * 60_000)) return res.status(429).send('Too many export requests. Try again later.');
  const { q, year } = historyFilters(req);
  const rows = await filteredPayouts(q, year).whereNot('payouts.demo', true).select('payouts.*', 'affiliates.display_name as affiliate_name', 'affiliates.email as affiliate_email', 'users.full_name as recorded_by_name').orderBy('payouts.paid_at', 'desc');
  const lines = [['Recorded paid date (UTC)', 'Affiliate', 'Affiliate email', 'Amount', 'Currency', 'Payment reference', 'Recorded by']];
  for (const row of rows) lines.push([new Date(Number(row.paid_at)).toISOString(), row.affiliate_name, row.affiliate_email, (Number(row.amount_cents) / 100).toFixed(2), row.currency, row.reference, row.recorded_by_name || 'System']);
  res.setHeader('Content-Disposition', 'attachment; filename="affiliate-payouts.csv"');
  res.type('text/csv').send(lines.map(line => line.map(csvCell).join(',')).join('\r\n'));
});

async function payoutContext(affiliate: any, error: string | null = null) {
  const summary = await balance(Number(affiliate.id));
  let payment = payoutMethod(affiliate);
  const entries = await db('commission_entries').join('orders', 'orders.id', 'commission_entries.order_id').where('commission_entries.affiliate_id', affiliate.id).whereNull('commission_entries.payout_id').where('commission_entries.available_at', '<=', Date.now()).where(function () { this.where('orders.review_reason', '').orWhere('commission_entries.amount_cents', '<', 0); }).select('commission_entries.*', 'orders.name as order_name', 'orders.public_ref as order_ref', 'orders.demo as order_demo').orderBy('commission_entries.created_at');
  const payouts = await db('payouts').leftJoin('users', 'users.id', 'payouts.recorded_by').where('payouts.affiliate_id', affiliate.id).select('payouts.*', 'users.full_name as recorded_by_name').orderBy('payouts.paid_at', 'desc').limit(50);
  const demoPayout = entries.length > 0 && entries.every(entry => entry.order_demo === true);
  const mixedPayout = entries.some(entry => entry.order_demo === true) && !demoPayout;
  if (demoPayout) payment = {method:'simulation',destination:'No transfer — demo only',ready:true};
  return { affiliate, demoPayout, mixedPayout, codes: await codesFor(Number(affiliate.id)), summary, payment, entries, payouts, payoutToken: signReview(affiliate, summary.available_cents), canPay: !mixedPayout && Boolean(affiliate.active) && payment.ready && summary.available_cents > 0, error, success: null };
}
adminRouter.get('/manage/payouts/:id', async (req, res) => {
  const affiliate = await getAffiliate(req.params.id);
  if (!affiliate) return res.status(404).send('Affiliate not found.');
  res.render('admin-payout-detail', await payoutContext(affiliate));
});
adminRouter.post('/manage/payouts/:id', async (req, res) => {
  let affiliate = await getAffiliate(req.params.id);
  if (!affiliate) return res.status(404).send('Affiliate not found.');
  try {
    if (await rateLimit(`payout:${req.user!.id}`, 15, 15 * 60_000)) throw new AdminInputError('Too many attempts. Try again later.');
    if (!req.user!.password_hash || !await verifyPassword(String(req.body.current_password || ''), req.user!.password_hash)) throw new AdminInputError('Your current admin password is required.');
    if (!checked(req.body.confirmed)) throw new AdminInputError('Confirm the payout review before recording.');
    const review = readReview(req.body.payout_token), expected = Number(req.body.expected_cents);
    if (review.affiliate !== Number(affiliate.id) || !Number.isSafeInteger(expected) || expected !== review.amount) throw new AdminInputError('The payout amount changed. Refresh and verify it before recording.');
    await recordPayout({ affiliateId: Number(affiliate.id), actorId: req.user!.id, reference: String(req.body.reference || ''), expectedCents: expected, destinationFingerprint: review.destination, simulation: checked(req.body.simulation) });
    return res.redirect('/manage/payouts?recorded=1');
  } catch (error) {
    if (!(error instanceof AdminInputError) && !(error instanceof LedgerError) && !isDuplicate(error)) throw error;
    affiliate = await getAffiliate(req.params.id);
    return res.status(400).render('admin-payout-detail', await payoutContext(affiliate, isDuplicate(error) ? 'That payment reference was already recorded. Check history before making another transfer.' : (error as Error).message));
  }
});
