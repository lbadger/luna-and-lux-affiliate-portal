/** Server-only Shopify Admin API integration. Never imports buyer identity. */
import { config } from './config.js';

export class ShopifyError extends Error {}
export class ShopifyNotFound extends ShopifyError {}

export interface OrderSnapshot {
  shopify_id: string; name: string; discount_codes: string[]; currency: string;
  created_at: number; updated_at: number; paid_at: number | null;
  financial_status: string; eligible_cents: number; total_cents: number;
  cancelled: boolean; test: boolean; items: { title: string; quantity: number }[];
  review_reason: string; click_id: string | null;
}

export const ORDER_QUERY = `query AffiliateOrder($id: ID!, $after: String) {
  order(id: $id) {
    id name createdAt processedAt updatedAt cancelledAt test currencyCode
    discountCodes displayFinancialStatus fullyPaid
    customAttributes { key value }
    currentTotalPriceSet { shopMoney { amount currencyCode } }
    refundDiscrepancySet { shopMoney { amount currencyCode } }
    disputes { id status }
    lineItems(first: 100, after: $after) {
      nodes { id title variantTitle quantity currentQuantity isGiftCard
        priceAfterAllDiscountsBeforeTaxesSet { shopMoney { amount currencyCode } }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;
const UPDATED_ORDERS_QUERY = `query UpdatedAffiliateOrders($query: String!, $after: String) {
  orders(first: 100, after: $after, query: $query, sortKey: UPDATED_AT) {
    nodes { id } pageInfo { hasNextPage endCursor }
  }
}`;
const SCOPES_QUERY = `query AffiliateScopes { currentAppInstallation { accessScopes { handle } } }`;
const WEBHOOKS_QUERY = `query AffiliateWebhooks($after: String) {
  webhookSubscriptions(first: 100, after: $after) { nodes { id topic uri } pageInfo { hasNextPage endCursor } }
}`;
const CREATE_WEBHOOK_MUTATION = `mutation AffiliateWebhook($topic: WebhookSubscriptionTopic!, $subscription: WebhookSubscriptionInput!) {
  webhookSubscriptionCreate(topic: $topic, webhookSubscription: $subscription) {
    webhookSubscription { id topic uri } userErrors { field message }
  }
}`;
export const WEBHOOK_TOPICS: Record<string, string> = {
  'orders/create': 'ORDERS_CREATE', 'orders/paid': 'ORDERS_PAID',
  'orders/updated': 'ORDERS_UPDATED', 'orders/cancelled': 'ORDERS_CANCELLED',
  'orders/delete': 'ORDERS_DELETE', 'refunds/create': 'REFUNDS_CREATE',
  'app/uninstalled': 'APP_UNINSTALLED',
};
export function configured(): boolean {
  return Boolean(config.shopifyShop && (config.shopifyAccessToken || (config.shopifyClientId && config.shopifyClientSecret)));
}

/** Parse decimal cents with half-away-from-zero rounding; never floating point. */
export function moneyCents(money: unknown): number {
  const amount = (money as { amount?: unknown } | undefined)?.amount;
  if (typeof amount !== 'string' && typeof amount !== 'number') throw new ShopifyError('Shopify returned an invalid money amount.');
  const match = /^(-?)(\d{1,10})(?:\.(\d{1,20}))?$/.exec(String(amount));
  if (!match) throw new ShopifyError('Shopify returned an invalid money amount.');
  const whole = BigInt(match[2]!);
  if (whole > 1_000_000_000n) throw new ShopifyError('Shopify returned an invalid money amount.');
  const decimal = (match[3] || '').padEnd(3, '0');
  const cents = whole * 100n + BigInt(decimal.slice(0, 2)) + (decimal[2]! >= '5' ? 1n : 0n);
  return Number(match[1] ? -cents : cents);
}
function date(value: unknown): number {
  if (typeof value !== 'string' || !/(Z|[+-]\d\d:\d\d)$/.test(value)) throw new ShopifyError('Shopify returned an invalid timestamp.');
  const n = Date.parse(value);
  if (!Number.isFinite(n)) throw new ShopifyError('Shopify returned an invalid timestamp.');
  return n;
}
export function orderGid(value: unknown): string {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) throw new ShopifyError('Invalid Shopify order identifier.');
  const s = String(value ?? '');
  if (/^[1-9][0-9]{0,24}$/.test(s)) return `gid://shopify/Order/${s}`;
  if (/^gid:\/\/shopify\/Order\/[1-9][0-9]{0,24}$/.test(s)) return s;
  throw new ShopifyError('Invalid Shopify order identifier.');
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Input comes from the pinned GraphQL query, after complete line pagination. */
export function normalizeOrder(order: any, lines: any[], now = Date.now()): OrderSnapshot {
  try {
    const total = order.currentTotalPriceSet.shopMoney;
    const currency = total.currencyCode;
    if (!/^[A-Z]{3}$/.test(currency)) throw new ShopifyError('Order currency is invalid.');
    let eligible = 0;
    const reasons: string[] = [];
    const items: { title: string; quantity: number }[] = [];
    for (const line of lines) {
      const net = line.priceAfterAllDiscountsBeforeTaxesSet.shopMoney;
      if (net.currencyCode !== currency) throw new ShopifyError('Order currency is inconsistent; manual review is required.');
      const amount = moneyCents(net);
      if (amount < 0) reasons.push('Negative merchandise value requires review.');
      if (typeof line.isGiftCard !== 'boolean') throw new ShopifyError('Shopify returned incomplete line item data.');
      if (!line.isGiftCard) eligible += Math.max(0, amount);
      if (!Number.isSafeInteger(eligible)) throw new ShopifyError('Order merchandise amount is outside the supported range.');
      if (!Number.isInteger(line.currentQuantity) || line.currentQuantity < 0) throw new ShopifyError('Shopify returned an invalid line quantity.');
      let title = String(line.title);
      const variant = String(line.variantTitle ?? '');
      if (variant && variant !== 'Default Title') title += ` · ${variant}`;
      items.push({ title: title.slice(0, 250), quantity: line.currentQuantity });
    }
    const discrepancy = order.refundDiscrepancySet.shopMoney;
    if (discrepancy.currencyCode !== currency) throw new ShopifyError('Order refund currency is inconsistent.');
    if (moneyCents(discrepancy) !== 0) reasons.push('Refund amount differs from item allocation; review before payout.');
    if (!Array.isArray(order.disputes)) throw new ShopifyError('Shopify returned incomplete dispute data.');
    if (order.disputes.some((d: any) => !['WON', 'PREVENTED'].includes(d.status))) reasons.push('Payment dispute requires review before payout.');
    const attr = (order.customAttributes || []).find((a: any) => a.key === 'affiliate_click_id');
    const clickId = typeof attr?.value === 'string' && uuid.test(attr.value) ? attr.value.toLowerCase() : null;
    const status = String(order.displayFinancialStatus || 'PENDING');
    return {
      shopify_id: orderGid(order.id), name: String(order.name).slice(0, 100),
      discount_codes: (order.discountCodes || []).map((code: unknown) => String(code).trim().toUpperCase()),
      currency, created_at: date(order.createdAt), updated_at: date(order.updatedAt),
      // Shopify has no paidAt; first observation starts the hold, never backdated.
      paid_at: ['PAID', 'PARTIALLY_REFUNDED'].includes(status) ? now : null,
      financial_status: status, eligible_cents: eligible, total_cents: Math.max(0, moneyCents(total)),
      cancelled: Boolean(order.cancelledAt), test: Boolean(order.test), items,
      review_reason: [...new Set(reasons)].join(' ').slice(0, 500), click_id: clickId,
    };
  } catch (e) {
    if (e instanceof ShopifyError) throw e;
    throw new ShopifyError('Shopify returned an incomplete order snapshot; sync will retry.');
  }
}
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
type Json = Record<string, any>;
type PageInfo = {hasNextPage: boolean; endCursor: string | null};

/** Bounded single-shop client. Tokens remain server-side in process memory. */
export class ShopifyClient {
  readonly shop: string;
  readonly version: string;
  private token = '';
  private expiresAt = 0;
  private tokenPromise: Promise<string> | null = null;
  private nextRequestAt = 0;
  constructor(private readonly fetcher: typeof fetch = fetch) {
    this.shop = config.shopifyShop.trim().toLowerCase();
    this.version = config.shopifyApiVersion;
    if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(this.shop)) throw new ShopifyError('Set SHOPIFY_SHOP to the store’s myshopify.com domain.');
    if (!/^20\d{2}-(01|04|07|10)$/.test(this.version) || this.version < '2026-07') throw new ShopifyError('Use a pinned Shopify API version from 2026-07 or later.');
  }
  private async request(path: string, payload: Json, options: {token?: string; form?: boolean; retry?: boolean} = {}): Promise<Json> {
    const headers: Record<string, string> = { 'Content-Type': options.form ? 'application/x-www-form-urlencoded' : 'application/json', Accept: 'application/json', 'User-Agent': 'LunaLuxAffiliatePortal/2.0' };
    if (options.token) headers['X-Shopify-Access-Token'] = options.token;
    const body = options.form ? new URLSearchParams(payload).toString() : JSON.stringify(payload);
    for (let attempt = 0; attempt < (options.retry === false ? 1 : 4); attempt++) {
      let response: Response;
      try {
        // Never forward credentials to a redirect destination.
        response = await this.fetcher(`https://${this.shop}${path}`, {method:'POST', headers, body, redirect:'error', signal:AbortSignal.timeout(20_000)});
      } catch {
        if (options.retry !== false && attempt < 3) { await wait(2 ** attempt * 1000); continue; }
        throw new ShopifyError('Shopify could not be reached; sync will retry.');
      }
      if (!response.ok) {
        await response.body?.cancel();
        if ([429,500,502,503,504].includes(response.status) && options.retry !== false && attempt < 3) {
          const retryAfter = Number(response.headers.get('retry-after'));
          await wait(Math.min(30, Math.max(1, retryAfter || 2 ** attempt)) * 1000); continue;
        }
        if (response.status === 401) throw new ShopifyError('Shopify authentication failed; check app credentials and installation.');
        if (response.status === 403) throw new ShopifyError('Shopify denied access; check the app’s granted scopes.');
        throw new ShopifyError(`Shopify HTTP request failed (${response.status}).`);
      }
      try {
        const reader = response.body?.getReader();
        if (!reader) throw new ShopifyError('Shopify returned an empty response.');
        const chunks: Uint8Array[] = []; let bytes = 0;
        while (true) {
          const {done, value} = await reader.read(); if (done) break;
          bytes += value.length;
          if (bytes > 8 * 1024 * 1024) { await reader.cancel(); throw new ShopifyError('Shopify response exceeded the safe response limit.'); }
          chunks.push(value);
        }
        const result: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error();
        return result as Json;
      } catch (e) {
        if (e instanceof ShopifyError) throw e;
        throw new ShopifyError('Shopify returned an invalid JSON response.');
      }
    }
    throw new ShopifyError('Shopify request retries exhausted.');
  }
  async accessToken(): Promise<string> {
    if (config.shopifyAccessToken) return config.shopifyAccessToken;
    if (this.token && Date.now() < this.expiresAt) return this.token;
    if (this.tokenPromise) return this.tokenPromise;
    this.tokenPromise = (async () => {
      if (!config.shopifyClientId || !config.shopifyClientSecret) throw new ShopifyError('Configure the Shopify app client ID and secret, or an existing access token.');
      const result = await this.request('/admin/oauth/access_token', {
        grant_type:'client_credentials', client_id:config.shopifyClientId, client_secret:config.shopifyClientSecret,
      }, {form:true});
      const expiry = Number(result.expires_in);
      if (typeof result.access_token !== 'string' || !result.access_token || !Number.isFinite(expiry) || expiry <= 0) throw new ShopifyError('Shopify did not issue an expiring access token; check app organization and installation.');
      this.token = result.access_token;
      this.expiresAt = Date.now() + Math.max(1, expiry - Math.min(300, expiry / 10)) * 1000;
      return this.token;
    })();
    try { return await this.tokenPromise; } finally { this.tokenPromise = null; }
  }
  async graphql(query: string, variables: Json = {}, mutation = false): Promise<Json> {
    for (let attempt = 0; attempt < 4; attempt++) {
      const delay = this.nextRequestAt - Date.now(); if (delay > 0) await wait(Math.min(30_000, delay));
      let result: Json;
      try {
        result = await this.request(`/admin/api/${this.version}/graphql.json`, {query, variables}, {token:await this.accessToken(), retry:!mutation});
      } catch (e) {
        if (e instanceof ShopifyError && e.message.includes('authentication failed') && !config.shopifyAccessToken && attempt === 0 && !mutation) {
          this.token = ''; this.expiresAt = 0; continue;
        }
        throw e;
      }
      const cost = result.extensions?.cost;
      const restore = Math.max(1, Number(cost?.throttleStatus?.restoreRate || 50));
      const available = Number(cost?.throttleStatus?.currentlyAvailable ?? 1000);
      const requested = Number(cost?.requestedQueryCost ?? 10);
      const waitSeconds = (requested - available) / restore;
      this.nextRequestAt = Date.now() + (Number.isFinite(waitSeconds) ? Math.min(30, Math.max(0, waitSeconds)) * 1000 : 1000);
      if (result.errors?.length) {
        const codes = new Set(result.errors.map((e: any) => e.extensions?.code));
        if (codes.size === 1 && codes.has('THROTTLED') && attempt < 3 && !mutation) { await wait(2 ** attempt * 1000); continue; }
        if (codes.has('ACCESS_DENIED')) throw new ShopifyError('Shopify denied a query field; check read_orders and history permissions.');
        throw new ShopifyError('Shopify rejected the query; check the pinned API version and app scopes.');
      }
      if (!result.data || typeof result.data !== 'object') throw new ShopifyError('Shopify returned no query data.');
      return result.data;
    }
    throw new ShopifyError('Shopify throttled the request; sync will retry.');
  }
  async grantedScopes(): Promise<Set<string>> {
    const data = await this.graphql(SCOPES_QUERY);
    return new Set((data.currentAppInstallation?.accessScopes || []).map((s: any) => String(s.handle)));
  }
  async *listUpdatedOrderIds(since: number, before: number): AsyncGenerator<string> {
    let after: string | null = null; const seen = new Set<string>();
    const query = `updated_at:>='${new Date(since).toISOString()}' updated_at:<='${new Date(before).toISOString()}'`;
    while (true) {
      const data = await this.graphql(UPDATED_ORDERS_QUERY, {query, after});
      for (const node of data.orders.nodes) yield orderGid(node.id);
      const page = data.orders.pageInfo;
      if (!page.hasNextPage) return;
      after = page.endCursor;
      if (!after || seen.has(after)) throw new ShopifyError('Shopify returned an invalid pagination cursor.');
      seen.add(after);
    }
  }
  async fetchOrder(shopifyId: string): Promise<OrderSnapshot> {
    const gid = orderGid(shopifyId);
    for (let retry = 0; retry < 2; retry++) {
      let after: string | null = null; let first: any = null;
      const lines: any[] = []; const seen = new Set<string>(); const seenLines = new Set<string>();
      while (true) {
        const order: Json | null = (await this.graphql(ORDER_QUERY, {id:gid, after})).order;
        if (!order) throw new ShopifyNotFound('Order unavailable; check history access or whether it was deleted.');
        if (!first) first = order;
        else if (first.updatedAt !== order.updatedAt) break;
        for (const line of order.lineItems.nodes) {
          if (typeof line.id !== 'string' || seenLines.has(line.id)) throw new ShopifyError('Shopify returned duplicate or invalid order lines.');
          seenLines.add(line.id); lines.push(line);
        }
        const page: PageInfo = order.lineItems.pageInfo;
        if (!page.hasNextPage) return normalizeOrder(first, lines);
        after = page.endCursor;
        if (!after || seen.has(after)) throw new ShopifyError('Shopify returned an invalid line pagination cursor.');
        seen.add(after);
      }
    }
    throw new ShopifyError('Order changed during sync; it will be retried.');
  }
  /** Operator-run setup only. Never called by normal request/sync paths. */
  async installWebhooks(endpoint: string): Promise<{topic: string; status: string}[]> {
    const url = new URL(endpoint);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.search) throw new ShopifyError('Webhook endpoint must be a clean HTTPS URL.');
    if (url.origin !== new URL(config.publicUrl).origin || !/^\/webhooks\/shopify\/?$/.test(url.pathname)) throw new ShopifyError('Webhook endpoint must match PUBLIC_URL/webhooks/shopify.');
    const existing = new Set<string>(); const seen = new Set<string>(); let after: string | null = null;
    while (true) {
      const page: {nodes: Json[]; pageInfo: PageInfo} = (await this.graphql(WEBHOOKS_QUERY, {after})).webhookSubscriptions;
      for (const n of page.nodes) existing.add(`${n.topic}\n${n.uri}`);
      if (!page.pageInfo.hasNextPage) break;
      after = page.pageInfo.endCursor;
      if (!after || seen.has(after)) throw new ShopifyError('Shopify returned an invalid webhook pagination cursor.');
      seen.add(after);
    }
    const results: {topic:string; status:string}[] = [];
    for (const topic of Object.values(WEBHOOK_TOPICS)) {
      if (existing.has(`${topic}\n${endpoint}`)) { results.push({topic, status:'already configured'}); continue; }
      const payload = (await this.graphql(CREATE_WEBHOOK_MUTATION, {topic, subscription:{uri:endpoint, format:'JSON'}}, true)).webhookSubscriptionCreate;
      if (payload.userErrors?.length || !payload.webhookSubscription) throw new ShopifyError('Shopify rejected a webhook subscription; check endpoint and scopes.');
      results.push({topic, status:'created'});
    }
    return results;
  }
}
