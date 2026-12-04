import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { Database, Query } from './store.js';
import { db } from './db.js';
import { config } from './config.js';
import { reconcileOrder } from './commission.js';
import { configured, ShopifyClient, ShopifyError, ShopifyNotFound } from './shopify.js';

const DAY = 86400_000;
const MAX_EVENT_ATTEMPTS = 8;
const EVENT_LEASE_MS = 15 * 60_000;
export async function setState(key: string, value: string, database: Database = db): Promise<void> {
  const updated_at = Date.now();
  await database('sync_state').insert({key, value:value.slice(0,1000), updated_at}).onConflict('key').merge({value:value.slice(0,1000),updated_at});
}
async function acquireLease(key: string, duration = 30*60_000): Promise<string | null> {
  await db('sync_state').insert({key,value:'',updated_at:Date.now()}).onConflict('key').ignore();
  const row = await db('sync_state').where({key}).first();
  try { if (JSON.parse(row.value).expires > Date.now()) return null; } catch { /* unleased */ }
  const value = JSON.stringify({token:randomUUID(),expires:Date.now()+duration});
  const changed = await db('sync_state').where({key,value:row.value}).update({value,updated_at:Date.now()});
  return changed ? value : null;
}
async function renewLease(key: string, previous: string, database: Database = db): Promise<string> {
  const value = JSON.stringify({token:JSON.parse(previous).token,expires:Date.now()+30*60_000});
  if (!await database('sync_state').where({key,value:previous}).update({value,updated_at:Date.now()})) throw new ShopifyError('Sync ownership changed; another worker will reconcile remaining orders.');
  return value;
}
async function releaseLease(key: string, value: string): Promise<void> { await db('sync_state').where({key,value}).update({value:'',updated_at:Date.now()}); }

export async function markOrderUnavailable(gid: string, reason = 'Order unavailable in Shopify; review history permissions or deletion before payout.'): Promise<void> {
  await db.transaction(async (trx) => {
    // Consistent with reconcile: order -> affiliate. Do not destroy accounting history.
    const order = await trx('orders').where({shopify_id:gid}).forUpdate().first();
    if (!order) return;
    if (order.affiliate_id) await trx('affiliates').where({id:order.affiliate_id}).forUpdate().first();
    if (order.review_reason !== reason) {
      await trx('orders').where({id:order.id}).update({review_reason:reason,sync_at:Date.now()});
      await trx('audit_events').insert({actor_id:null,event:'order_sync_review',object_id:gid,detail:reason,created_at:Date.now()});
    }
  });
}
export interface SyncClient {
  grantedScopes(): Promise<Set<string>>;
  listUpdatedOrderIds(since: number,before: number): AsyncIterable<string>;
  fetchOrder(id: string): ReturnType<ShopifyClient['fetchOrder']>;
}
export async function syncShopify(options: {client?: SyncClient; days?: number; full?: boolean} = {}): Promise<number> {
  if (!options.client && !configured()) throw new ShopifyError('Shopify is not configured yet.');
  if (await db('sync_state').where({key:'shopify_disabled',value:'uninstalled'}).first()) throw new ShopifyError('Shopify app was uninstalled; reinstall and clear the disabled state before syncing.');
  let lease = await acquireLease('shopify_sync_lease');
  if (!lease) return 0;
  const cutoff = Date.now(); const lookback = options.days ?? config.syncLookbackDays;
  if (!Number.isInteger(lookback) || lookback < 1 || lookback > 3650) { await releaseLease('shopify_sync_lease',lease); throw new ShopifyError('Sync lookback must be between 1 and 3650 days.'); }
  let since = cutoff - lookback*DAY;
  const checkpoint = await db('sync_state').where({key:'shopify_last_sync'}).first();
  if (checkpoint && !options.full && options.days === undefined) {
    const timestamp = Date.parse(checkpoint.value);
    if (Number.isFinite(timestamp)) since = Math.max(since,timestamp-5*60_000);
  }
  let count = 0;
  try {
    const client = options.client || new ShopifyClient();
    const scopes = await client.grantedScopes();
    if (!scopes.has('read_orders')) throw new ShopifyError('The Shopify app needs read_orders access.');
    if (!scopes.has('read_all_orders')) {
      await setState('shopify_history_warning','Orders created more than 60 days ago are unavailable. Enable read_all_orders to reconcile older refunds.');
      if (lookback > 60) throw new ShopifyError('Historical imports beyond 60 days require read_all_orders.');
    } else await setState('shopify_history_warning','');
    for await (const gid of client.listUpdatedOrderIds(since,cutoff)) {
      lease = await renewLease('shopify_sync_lease',lease);
      try { await reconcileOrder(await client.fetchOrder(gid),db); }
      catch (e) { if (e instanceof ShopifyNotFound) await markOrderUnavailable(gid); throw e; }
      count++;
    }
    await db.transaction(async (trx) => {
      lease = await renewLease('shopify_sync_lease',lease!,trx);
      await setState('shopify_last_sync',new Date(cutoff).toISOString(),trx);
      await setState('shopify_last_success',new Date().toISOString(),trx);
      await setState('shopify_last_error','',trx);
    });
    return count;
  } catch (e) {
    await setState('shopify_last_error',e instanceof ShopifyError ? e.message : 'Sync failed; check worker and database. No checkpoint advanced.');
    throw e;
  } finally { await releaseLease('shopify_sync_lease',lease!); }
}
export async function claimEvent(): Promise<any | null> {
  const now = Date.now();
  const candidates = await db('webhook_events').where('attempts','<',MAX_EVENT_ATTEMPTS).andWhere((q) => {
    q.where('status','pending').orWhere((s) => s.where('status','error').andWhere('updated_at','<=',now-30_000)).orWhere((s) => s.where('status','processing').andWhere('updated_at','<',now-EVENT_LEASE_MS));
  }).orderBy('created_at','asc').limit(100);
  for (const row of candidates) {
    if (row.status === 'error' && Number(row.updated_at) > now - Math.min(3600_000,30_000*2**Math.max(0,Number(row.attempts)-1))) continue;
    const changed = await db('webhook_events').where({id:row.id,status:row.status,updated_at:row.updated_at,attempts:row.attempts}).update({status:'processing',attempts:Number(row.attempts)+1,updated_at:now,error:''});
    if (changed) return {...row,status:'processing',attempts:Number(row.attempts)+1,updated_at:now};
  }
  return null;
}
export async function processWebhooks(options: {limit?: number; client?: Pick<SyncClient,'fetchOrder'>} = {}): Promise<number> {
  let processed = 0; let client = options.client;
  const limit = Math.max(1,Math.min(100,options.limit ?? 25));
  for (let i = 0; i < limit; i++) {
    const event = await claimEvent(); if (!event) break;
    try {
      if (event.topic === 'app/uninstalled') {
        await setState('shopify_disabled','uninstalled'); await setState('shopify_last_error','The Shopify app was uninstalled; synchronization is disabled.');
      } else if (event.topic === 'orders/delete') await markOrderUnavailable(event.shopify_order_id,'Order was deleted in Shopify; review before payout.');
      else {
        if (await db('sync_state').where({key:'shopify_disabled',value:'uninstalled'}).first()) throw new ShopifyError('Shopify app is uninstalled; reinstall before processing events.');
        client ||= new ShopifyClient();
        try { await reconcileOrder(await client.fetchOrder(event.shopify_order_id),db); }
        catch (e) { if (e instanceof ShopifyNotFound) await markOrderUnavailable(event.shopify_order_id); throw e; }
      }
      const changed = await db('webhook_events').where({id:event.id,status:'processing',updated_at:event.updated_at,attempts:event.attempts}).update({status:'done',error:'',updated_at:Date.now()});
      if (changed) processed++;
    } catch (e) {
      const message = e instanceof ShopifyError ? e.message : 'Event processing failed; check worker configuration and database.';
      await db('webhook_events').where({id:event.id,status:'processing',updated_at:event.updated_at,attempts:event.attempts}).update({status:'error',error:message.slice(0,500),updated_at:Date.now()});
      await setState('shopify_last_error',message);
    }
  }
  return processed;
}
export async function dailyCleanup(): Promise<void> {
  const previous = await db('sync_state').where({key:'last_cleanup'}).first();
  if (previous && Date.now()-Number(previous.value) < DAY) return;
  let lease = await acquireLease('cleanup_lease'); if (!lease) return;
  try {
    const now = Date.now();
    // Bounded independent cleanup transactions stay below DynamoDB's atomic-write
    // limit. The daily checkpoint advances only after every page is processed.
    const remove = async (query: () => ReturnType<typeof db>) => {
      while (await query().limit(25).delete()) { /* process the next bounded page */ }
    };
    await remove(() => db('sessions').where('expires_at','<',now));
    await remove(() => db('rate_limits').where('window_start','<',now-2*DAY));
    await remove(() => db('invitations').where('expires_at','<',now-30*DAY));
    await remove(() => db('webhook_events').where({status:'done'}).andWhere('updated_at','<',now-config.webhookRetentionDays*DAY));
    for (;;) {
      const clicks = await db('referral_clicks').where('created_at','<',now-config.clickRetentionDays*DAY).limit(25);
      if (!clicks.length) break;
      for (const click of clicks) {
        while (await db('orders').where({click_id:click.id}).limit(25).update({click_id:null})) { /* unlink a bounded page */ }
        await db('referral_clicks').where({id:click.id}).delete();
      }
    }
    await setState('last_cleanup',String(now));
  } finally { await releaseLease('cleanup_lease',lease); }
}
export async function workerMain(once = false): Promise<void> {
  let stopping = false; let nextSync = 0; let client: ShopifyClient | undefined;
  const stop = () => { stopping = true; };
  process.on('SIGINT',stop); process.on('SIGTERM',stop);
  try {
    while (!stopping) {
      try {
        await dailyCleanup();
        await setState('worker_heartbeat',new Date().toISOString());
        if (await db('sync_state').where({key:'sync_requested',value:'1'}).update({value:'0',updated_at:Date.now()})) nextSync = 0;
        if (configured()) {
          client ||= new ShopifyClient();
          await processWebhooks({client});
          if (Date.now() >= nextSync) { await syncShopify({client}); nextSync = Date.now()+config.syncIntervalSeconds*1000; }
        } else await setState('shopify_last_error','Shopify is not configured yet.');
      } catch (e) {
        // Upstream bodies, secrets, SQL values, and raw exception text never reach logs.
        process.stderr.write(`${e instanceof ShopifyError ? e.message : 'Worker cycle failed; check database and configuration.'}\n`);
        nextSync = Date.now()+60_000;
      }
      if (once) break;
      for (let i = 0; i < 10 && !stopping; i++) await new Promise<void>((resolve) => setTimeout(resolve,1000));
    }
  } finally {
    process.off('SIGINT',stop); process.off('SIGTERM',stop);
  }
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  workerMain(process.argv.includes('--once')).catch(() => { process.stderr.write('Worker stopped unexpectedly.\n'); process.exitCode=1; }).finally(() => db.destroy());
}
