import { Router, type Request } from 'express';
import type { Database, Query } from './store.js';
import { db } from './db.js';
import { config } from './config.js';
import { decrypt, encrypt } from './crypto.js';
import { authorizeSensitiveChange, rateLimit, requireAffiliate } from './auth.js';
import { balance } from './commission.js';
import { campaignClicks } from './campaigns.js';

export const portalRouter = Router();
const DAY = 86_400_000;
const orderFields = ['id', 'public_ref', 'code', 'currency', 'created_at', 'financial_status', 'eligible_cents', 'target_commission_cents', 'review_reason', 'cancelled', 'click_id'];

export function reportWindow(value: unknown, now = Date.now()) {
  const candidate = typeof value === 'string' ? Number(value) : 30;
  const days = [7, 30, 90].includes(candidate) ? candidate : 30;
  return { days, since: now - days * DAY, now };
}

function qualifying(query: Query, prefix = '') {
  return query.where(`${prefix}test`, false).where(`${prefix}cancelled`, false)
    .where(`${prefix}review_reason`, '').whereIn(`${prefix}financial_status`, ['PAID', 'PARTIALLY_REFUNDED']).where(`${prefix}currency`, 'USD');
}

function finiteNumber(value: unknown) { const n = Number(value); return Number.isFinite(n) ? n : 0; }
function timestamp(value: unknown): number | null {
  if (!value) return null;
  const n = Number(value);
  if (Number.isFinite(n) && n > 0) return n;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}
function dayKey(value: number) {
  // One explicit store timezone keeps daily charts consistent between server hosts.
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Denver', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(value));
}

export async function affiliateAnalytics(affiliateId: number, days: number, now = Date.now(), database = db) {
  const since = now - days * DAY;
  const clicks = () => campaignClicks(database('referral_clicks').where({ affiliate_id: affiliateId, counted: true })).where('created_at', '>=', since).where('created_at', '<=', now);
  const orders = () => qualifying(database('orders').where('affiliate_id', affiliateId)).where('created_at', '>=', since).where('created_at', '<=', now);
  // Conversion is a click cohort: a counted click in this period may convert later.
  const matched = () => qualifying(database('orders').where('affiliate_id', affiliateId)).whereIn('click_id', clicks().select('id')).where('created_at', '<=', now);
  const [clickTotals, orderTotals, matchedTotals, couponRows, codeTotals, clickRows, orderRows, campaignRows, campaignReferences] = await Promise.all([
    clicks().count({ clicks: '*' }).countDistinct({ visitors: 'visitor_hash' }).first(),
    orders().count({ orders: '*' }).sum({ net_sales_cents: 'eligible_cents', commission_cents: 'target_commission_cents' }).first(),
    matched().count({ click_orders: '*' }).countDistinct({ converting: 'click_id' }).sum({net_sales_cents:'eligible_cents'}).first(),
    orders().select('click_id'),
    database('orders').where({ affiliate_id: affiliateId, test: false }).whereBetween('created_at', [since, now]).count({ count: '*' }).first(),
    clicks().select('created_at'), matched().where('created_at', '>=', since).select('created_at'),
    clicks().select('campaign').count({ clicks: '*' }).countDistinct({ visitors: 'visitor_hash' }).groupBy('campaign').orderBy('clicks', 'desc').limit(20),
    campaignClicks(database('referral_clicks').where({ affiliate_id: affiliateId, counted: true })).select('id'),
  ]);
  const campaignIds = new Set(campaignReferences.map(row => row.id));
  const clickCount = finiteNumber(clickTotals?.clicks);
  const orderCount = finiteNumber((orderTotals as Record<string, unknown>)?.orders);
  const netSales = finiteNumber(orderTotals?.net_sales_cents);
  const stats = {
    clicks: clickCount, visitors: finiteNumber(clickTotals?.visitors), orders: orderCount,
    net_sales_cents: netSales, commission_cents: finiteNumber(orderTotals?.commission_cents),
    click_orders: finiteNumber((matchedTotals as Record<string, unknown>)?.click_orders),
    conversion_rate: clickCount ? Math.round(1000 * finiteNumber(matchedTotals?.converting) / clickCount) / 10 : 0,
    coupon_only_orders: couponRows.filter(row => !campaignIds.has(row.click_id)).length,
    campaign_aov_cents: finiteNumber(matchedTotals?.click_orders) ? Math.round(finiteNumber(matchedTotals?.net_sales_cents) / finiteNumber(matchedTotals?.click_orders)) : 0,
    aov_cents: orderCount ? Math.round(netSales / orderCount) : 0,
    code_uses: finiteNumber(codeTotals?.count),
  };
  const clickDays = new Map<string, number>(), orderDays = new Map<string, number>();
  for (const row of clickRows) { const key = dayKey(Number(row.created_at)); clickDays.set(key, (clickDays.get(key) || 0) + 1); }
  for (const row of orderRows) { const key = dayKey(Number(row.created_at)); orderDays.set(key, (orderDays.get(key) || 0) + 1); }
  const peak = Math.max(1, ...clickDays.values());
  const todayNoon = Date.parse(`${dayKey(now)}T12:00:00Z`);
  const daily = Array.from({ length: days }, (_, index) => {
    const date = todayNoon - (days - index - 1) * DAY;
    const key = dayKey(date), count = clickDays.get(key) || 0;
    return { label: new Intl.DateTimeFormat('en-US', { timeZone: 'America/Denver', month: 'short', day: 'numeric' }).format(date), clicks: count, orders: orderDays.get(key) || 0, bar_percent: Math.round(100 * count / peak) };
  });
  const campaigns = await Promise.all(campaignRows.map(async row => {
    const campaign = String((row as Record<string, unknown>).campaign || 'general');
    const totals = await campaignClicks(qualifying(database('orders as o').where('o.affiliate_id', affiliateId), 'o.')
      .join('referral_clicks as c', 'o.click_id', 'c.id').where('c.affiliate_id', affiliateId).where('c.counted', true)
      .where('c.campaign', campaign).whereBetween('c.created_at', [since, now]), 'c.')
      .count({ orders: 'o.id' }).sum({ net_sales_cents: 'o.eligible_cents' }).first();
    return { name: campaign, clicks: finiteNumber(row.clicks), visitors: finiteNumber(row.visitors), orders: finiteNumber(totals?.orders), net_sales_cents: finiteNumber(totals?.net_sales_cents) };
  }));
  return { stats, daily, campaigns };
}

export function referralUrl(code: string | undefined) {
  return code ? `${config.storeUrl}?ref=${encodeURIComponent(code)}` : '';
}

portalRouter.get('/', requireAffiliate, async (req, res) => {
  const affiliate = req.affiliate!;
  const { days, now } = reportWindow(req.query.days);
  const [analytics, codes, recent_orders, payout_summary, sync] = await Promise.all([
    affiliateAnalytics(Number(affiliate.id), days, now),
    db('affiliate_codes').where('affiliate_id', affiliate.id).select('code').orderBy('code'),
    db('orders').where({ affiliate_id: affiliate.id, test: false }).select(orderFields).orderBy('created_at', 'desc').orderBy('id', 'desc').limit(5),
    balance(Number(affiliate.id)), db('sync_state').where('key', 'shopify_last_success').first(),
  ]);
  res.render('dashboard', { affiliate, days, ...analytics, codes, recent_orders, payout_summary, commissionHoldDays: config.commissionHoldDays, referral_url: referralUrl(codes[0]?.code), synced_at: timestamp(sync?.value) });
});

portalRouter.get('/orders', requireAffiliate, async (req, res) => {
  const affiliateId = req.affiliate!.id;
  const { days, since, now } = reportWindow(req.query.days);
  const query = () => db('orders').where({ affiliate_id: affiliateId, test: false }).whereBetween('created_at', [since, now]);
  const total = finiteNumber((await query().count({ count: '*' }).first())?.count);
  const pages = Math.max(1, Math.ceil(total / 25));
  const requested = Number(req.query.page);
  const page = Number.isSafeInteger(requested) ? Math.min(pages, Math.max(1, requested)) : 1;
  const orders = await query().select(orderFields).orderBy('created_at', 'desc').orderBy('id', 'desc').limit(25).offset((page - 1) * 25);
  res.render('orders', { orders, days, page, pages, total });
});

export function csvCell(value: unknown) {
  let text = String(value ?? '');
  if (/^[=+\-@\t\r\n]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}
portalRouter.get(['/orders.csv', '/orders/export'], requireAffiliate, async (req, res) => {
  if (await rateLimit(`orders-export:${req.user!.id}`, 20, 3_600_000)) { res.status(429).send('Too many exports. Try again later.'); return; }
  const { since, now } = reportWindow(req.query.days);
  const rows = await db('orders').where({ affiliate_id: req.affiliate!.id, test: false }).whereBetween('created_at', [since, now]).select(orderFields).orderBy('created_at', 'desc');
  const lines = [['Reference', 'Date', 'Code', 'Status', 'Eligible sales USD', 'Commission USD', 'Tracked link purchase'].map(csvCell).join(',')];
  for (const row of rows) lines.push([row.public_ref, new Date(Number(row.created_at)).toISOString(), row.code, row.financial_status, (Number(row.eligible_cents) / 100).toFixed(2), (Number(row.target_commission_cents) / 100).toFixed(2), row.click_id ? 'Yes' : 'No'].map(csvCell).join(','));
  res.type('text/csv').attachment('my-affiliate-orders.csv').send(`${lines.join('\r\n')}\r\n`);
});

portalRouter.get('/links', requireAffiliate, async (req, res) => {
  const codes = await db('affiliate_codes').where('affiliate_id', req.affiliate!.id).select('code').orderBy('code');
  res.render('links', { codes, referral_url: referralUrl(codes[0]?.code), public_url: config.publicUrl });
});

portalRouter.get('/payouts', requireAffiliate, async (req, res) => {
  const id = Number(req.affiliate!.id);
  const [payouts, summary, entries] = await Promise.all([
    db('payouts').where('affiliate_id', id).select('id', 'amount_cents', 'currency', 'reference', 'paid_at').orderBy('paid_at', 'desc').limit(100), balance(id),
    db('commission_entries as e').join('orders as o', 'e.order_id', 'o.id').where('e.affiliate_id', id).where('o.affiliate_id', id)
      .select('e.id', 'e.amount_cents', 'e.available_at', 'e.reason', 'e.payout_id', 'e.created_at', 'o.public_ref', 'o.review_reason').orderBy('e.created_at', 'desc').orderBy('e.id', 'desc').limit(100),
  ]);
  res.render('payouts', { payouts, summary, entries, commission_hold_days: config.commissionHoldDays, commissionHoldDays: config.commissionHoldDays });
});

export type ProfileValues = Record<string, string>;
const profileLimits: Record<string, number> = { full_name: 150, phone: 40, address: 500, instagram: 100, tiktok: 100, youtube: 250, payout_method: 20, paypal: 254, venmo: 51 };
export function validateProfile(body: Record<string, unknown>): { values: ProfileValues; error: string | null } {
  const values: ProfileValues = {};
  for (const [field, limit] of Object.entries(profileLimits)) {
    if (body[field] !== undefined && typeof body[field] !== 'string') return { values, error: 'Enter one text value for each profile field.' };
    values[field] = String(body[field] || '').trim();
    if (values[field].length > limit || values[field].includes('\u0000')) return { values, error: `Please shorten the ${field.replaceAll('_', ' ')} field.` };
  }
  if (!['', 'paypal', 'venmo'].includes(values.payout_method!)) return { values, error: 'Choose PayPal or Venmo for your payout method.' };
  if (values.paypal && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.paypal)) return { values, error: 'Enter a valid PayPal email address.' };
  if (values.venmo && !/^@?[A-Za-z0-9_-]{2,50}$/.test(values.venmo)) return { values, error: 'Enter a valid Venmo username.' };
  if (values.youtube) {
    try { const url = new URL(values.youtube); if (!['https:', 'http:'].includes(url.protocol)) throw new Error(); }
    catch { return { values, error: 'Enter a complete YouTube link beginning with https://.' }; }
  }
  if (values.payout_method && !values[values.payout_method]) return { values, error: 'Enter the destination for your selected payout method.' };
  return { values, error: null };
}

async function profileContext(req: Request) {
  const identity = !req.user!.password_hash && await db('customer_identities').where('user_id', req.user!.id).first();
  const freshAt = Number(req.portalSession.data.shopify_reauthenticated_at || 0);
  return { shopify_account: Boolean(identity), shopify_fresh: Boolean(identity) && freshAt <= Date.now() && Date.now() - freshAt <= 300_000 };
}
portalRouter.get('/profile', requireAffiliate, async (req, res) => {
  const values = req.affiliate!.encrypted_profile ? decrypt<ProfileValues>(req.affiliate!.encrypted_profile) : {};
  res.render('profile', { values, ...await profileContext(req), success: req.query.saved === '1' ? 'Your contact and payout preferences have been saved.' : null });
});
portalRouter.post('/profile', requireAffiliate, async (req, res) => {
  if (await rateLimit(`profile:${req.user!.id}`, 15, 3_600_000)) { res.status(429).send('Too many profile changes. Try again later.'); return; }
  const { values, error } = validateProfile(req.body || {});
  const context = await profileContext(req);
  if (error) { res.status(400).render('profile', { values, ...context, error }); return; }
  const password = typeof req.body.current_password === 'string' ? req.body.current_password : '';
  if (!await authorizeSensitiveChange(req, password)) {
    res.status(400).render('profile', { values, ...context, error: context.shopify_account ? 'Confirm your Luna & Lux sign-in again before saving payout or contact details.' : 'Confirm your current password and account verification before saving these details.' }); return;
  }
  await db.transaction(async transaction => {
    const affiliate = await transaction('affiliates').where({ id: req.affiliate!.id, user_id: req.user!.id, active: true }).forUpdate().first();
    if (!affiliate) throw new Error('Affiliate unavailable');
    await transaction('affiliates').where('id', affiliate.id).update({ encrypted_profile: encrypt(values) });
    await transaction('audit_events').insert({ actor_id: req.user!.id, event: 'affiliate_profile_updated', object_id: String(affiliate.id), detail: 'Contact and payout preferences updated', created_at: Date.now() });
  });
  res.redirect(303, '/profile?saved=1');
});
