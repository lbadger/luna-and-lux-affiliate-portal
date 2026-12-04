import { Router, type Request, type Response } from 'express';
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { db } from './db.js';
import { config } from './config.js';
import { rateLimit } from './auth.js';
import { orderGid, ShopifyError, WEBHOOK_TOPICS } from './shopify.js';

function hmac(value: string): string { return createHmac('sha256', config.sessionSecret).update(value).digest('hex'); }
function equal(a: string, b: string): boolean {
  const aa = Buffer.from(a); const bb = Buffer.from(b);
  return aa.length === bb.length && timingSafeEqual(aa, bb);
}
function cookie(req: Request, name: string): string {
  const value = (req.headers.cookie || '').split(';').find((part) => part.trim().startsWith(`${name}=`));
  if (!value) return '';
  try { return decodeURIComponent(value.trim().slice(name.length + 1)); } catch { return ''; }
}
export function visitorToken(supplied: string): {id:string; token:string} {
  const [id, signature] = supplied.split('.');
  if (id && /^[a-f0-9]{32}$/.test(id) && signature && equal(signature, hmac(`visitor-cookie:${id}`))) return {id, token:supplied};
  const fresh = randomBytes(16).toString('hex');
  return {id:fresh, token:`${fresh}.${hmac(`visitor-cookie:${fresh}`)}`};
}
export function isAutomated(req: Pick<Request, 'method' | 'headers'>): boolean {
  const ua = String(req.headers['user-agent'] || '').toLowerCase();
  const purpose = `${req.headers.purpose || ''} ${req.headers['sec-purpose'] || ''}`.toLowerCase();
  return req.method !== 'GET' || /bot|crawl|spider|preview|facebookexternalhit|slackbot|discordbot|telegrambot|whatsapp|headless/.test(ua) || purpose.includes('prefetch');
}
export const trackingRouter = Router();
trackingRouter.get('/r/:code', async (req, res) => {
  const code = String(req.params.code).toUpperCase();
  if (!/^[A-Z0-9_-]{1,40}$/.test(code)) { res.sendStatus(404); return; }
  const mapped = await db('affiliate_codes as c').join('affiliates as a', 'a.id', 'c.affiliate_id').where({'c.code':code, 'a.active':true}).select('c.code', 'c.affiliate_id').first();
  if (!mapped) { res.sendStatus(404); return; }
  const candidate = typeof req.query.campaign === 'string' ? req.query.campaign : '';
  const campaign = /^[A-Za-z0-9_-]{1,80}$/.test(candidate) ? candidate : '';
  const target = new URL(config.storeUrl);
  target.searchParams.set('ref', mapped.code);
  // Old everyday /r/CODE links still work, but only explicitly named campaigns
  // record clicks, set analytics cookies, or attach click IDs and campaign UTMs.
  if (!campaign) {
    res.set('Cache-Control','no-store').set('Referrer-Policy','no-referrer').redirect(302, target.toString());
    return;
  }
  target.searchParams.set('utm_source', 'affiliate');
  target.searchParams.set('utm_medium', 'referral');
  target.searchParams.set('utm_campaign', campaign);
  // Host/path are server configuration; callers cannot choose redirect destinations.
  target.searchParams.delete('ll_click');
  const automated = isAutomated(req);
  const visitor = visitorToken(cookie(req, 'll_aff_visitor'));
  if (!automated) {
    const limited = await rateLimit(`click:${hmac(`ip:${req.ip || req.socket.remoteAddress || 'unknown'}`)}`,100,60_000);
    if (!limited) {
      const clickId = randomUUID();
      await db('referral_clicks').insert({id:clickId, affiliate_id:mapped.affiliate_id, code:mapped.code, campaign, campaign_tracked:true, visitor_hash:hmac(`visitor:${visitor.id}`), counted:true, created_at:Date.now()});
      target.searchParams.set('ll_click', clickId);
    }
    res.cookie('ll_aff_visitor', visitor.token, {maxAge:30*86400_000, httpOnly:true, secure:config.nodeEnv === 'production', sameSite:'lax', path:'/'});
  }
  res.set('Cache-Control','no-store').set('Referrer-Policy','no-referrer').redirect(302, target.toString());
});

/** Must receive express.raw() bytes, mounted before CSRF and JSON/urlencoded parsing. */
export async function webhookHandler(req: Request, res: Response): Promise<void> {
  const secret = config.shopifyWebhookSecret || config.shopifyClientSecret;
  if (!secret) { res.sendStatus(503); return; }
  if (req.method !== 'POST') { res.sendStatus(405); return; }
  const raw: unknown = req.body;
  if (!Buffer.isBuffer(raw)) { res.sendStatus(400); return; }
  if (raw.length > 2 * 1024 * 1024) { res.sendStatus(413); return; }
  const signature = String(req.headers['x-shopify-hmac-sha256'] || '');
  if (!/^[A-Za-z0-9+/]{43}=$/.test(signature)) { res.sendStatus(401); return; }
  const supplied = Buffer.from(signature, 'base64');
  const expected = createHmac('sha256', secret).update(raw).digest();
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) { res.sendStatus(401); return; }
  if (String(req.headers['x-shopify-shop-domain'] || '').trim().toLowerCase() !== config.shopifyShop.trim().toLowerCase()) { res.sendStatus(403); return; }
  const topic = String(req.headers['x-shopify-topic'] || '');
  const eventId = String(req.headers['x-shopify-webhook-id'] || '');
  if (!Object.hasOwn(WEBHOOK_TOPICS, topic) || !/^[A-Za-z0-9_-]{1,100}$/.test(eventId)) { res.sendStatus(400); return; }
  let gid = '';
  try {
    const payload = JSON.parse(raw.toString('utf8'));
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error();
    if (topic !== 'app/uninstalled') gid = orderGid(topic === 'refunds/create' ? payload.order_id : (payload.admin_graphql_api_id || payload.id));
  } catch (e) {
    if (e instanceof ShopifyError || e instanceof Error) { res.sendStatus(400); return; }
    throw e;
  }
  try {
    await db.transaction(async (trx) => {
      if (await trx('webhook_events').where({event_id:eventId}).first()) return;
      const now = Date.now();
      await trx('webhook_events').insert({event_id:eventId, topic, shopify_order_id:gid, status:'pending', attempts:0, error:'', created_at:now, updated_at:now}).onConflict('event_id').ignore();
      if (topic === 'app/uninstalled') {
        await trx('sync_state').insert({key:'shopify_disabled',value:'uninstalled',updated_at:now}).onConflict('key').merge({value:'uninstalled',updated_at:now});
      }
    });
  } catch {
    // Shopify retries; acknowledge only after a durable, PII-minimizing event exists.
    res.sendStatus(503); return;
  }
  res.status(200).json({received:true});
}
