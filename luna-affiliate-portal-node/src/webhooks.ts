import type { Request, Response } from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { db } from './db.js';
import { config } from './config.js';
import { orderGid, ShopifyError, WEBHOOK_TOPICS } from './shopify.js';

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
