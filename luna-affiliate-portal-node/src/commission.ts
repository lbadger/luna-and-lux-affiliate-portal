import { randomBytes } from 'node:crypto';
import type { Database, Query } from './store.js';
import { config } from './config.js';
import { db } from './db.js';
import { decrypt, encrypt, fingerprint } from './crypto.js';

export interface OrderSnapshot {
  shopify_id: string;
  demo?: boolean;
  name?: string;
  currency: string;
  created_at: number;
  updated_at: number;
  paid_at?: number | null;
  financial_status: string;
  eligible_cents: number;
  total_cents: number;
  cancelled?: boolean;
  test?: boolean;
  items?: unknown[];
  discount_codes: string[];
  review_reason?: string;
}

export interface CommissionBalance {
  earned_cents: number;
  pending_cents: number;
  available_cents: number;
  paid_cents: number;
  adjustments_cents: number;
}

export interface RecordPayoutInput {
  affiliateId: number;
  actorId: number;
  reference: string;
  expectedCents: number;
  destinationFingerprint: string;
  simulation?: boolean;
}

export class LedgerError extends Error {
  constructor(message: string, public code = 'invalid_ledger_action', public statusCode = 400) {
    super(message);
    this.name = 'LedgerError';
  }
}


const DAY_MS = 86_400_000;
const PAID_STATUSES = new Set(['PAID', 'PARTIALLY_REFUNDED']);

function safeInteger(value: unknown, label: string, minimum = 0): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) {
    throw new LedgerError(`${label} must be a safe integer.`, 'invalid_snapshot');
  }
  return value;
}

function sumCents(value: unknown): number {
  const amount = Number(value ?? 0);
  if (!Number.isSafeInteger(amount)) throw new LedgerError('The amount exceeds the supported accounting range.', 'amount_overflow');
  return amount;
}

function validateSnapshot(snapshot: OrderSnapshot): void {
  if (!snapshot || typeof snapshot.shopify_id !== 'string' || !snapshot.shopify_id || snapshot.shopify_id.length > 100) {
    throw new LedgerError('A valid Shopify order ID is required.', 'invalid_snapshot');
  }
  if (Boolean(snapshot.demo) !== snapshot.shopify_id.startsWith('demo:')) throw new LedgerError('Demo orders require a reserved demo identifier.', 'invalid_snapshot');
  if (snapshot.name !== undefined && (typeof snapshot.name !== 'string' || snapshot.name.length > 100)) {
    throw new LedgerError('The order name is invalid.', 'invalid_snapshot');
  }
  if (!/^[A-Z]{3}$/.test(snapshot.currency)) throw new LedgerError('A valid currency is required.', 'invalid_snapshot');
  if (!/^[A-Z_]{1,40}$/.test(snapshot.financial_status)) throw new LedgerError('A valid payment status is required.', 'invalid_snapshot');
  safeInteger(snapshot.created_at, 'Order creation time');
  safeInteger(snapshot.updated_at, 'Order update time');
  if (snapshot.paid_at != null) safeInteger(snapshot.paid_at, 'Order payment time');
  safeInteger(snapshot.eligible_cents, 'Eligible merchandise amount');
  safeInteger(snapshot.total_cents, 'Order total');
  if (!Array.isArray(snapshot.discount_codes) || snapshot.discount_codes.some(code => typeof code !== 'string' || code.length > 255)) {
    throw new LedgerError('A complete discount-code list is required.', 'invalid_snapshot');
  }
  if (snapshot.items !== undefined && !Array.isArray(snapshot.items)) throw new LedgerError('Order items must be an array.', 'invalid_snapshot');
}

/** Integer-only, half-up rounding; avoids floating point errors in commission totals. */
export function commissionCents(eligibleCents: number, rateBps: number): number {
  safeInteger(eligibleCents, 'Eligible merchandise amount');
  safeInteger(rateBps, 'Commission rate');
  if (rateBps > 10_000) throw new LedgerError('Commission rate must not exceed 100%.', 'invalid_rate');
  return sumCents((BigInt(eligibleCents) * BigInt(rateBps) + 5_000n) / 10_000n);
}

/**
 * Reconcile a complete, authoritative Shopify snapshot. Revision-checked DynamoDB
 * transactions serialize concurrent order reconciliation and payout records.
 * Existing ledger entries are never rewritten when orders change or are refunded.
 */
export async function reconcileOrder(snapshot: OrderSnapshot, database: Database = db): Promise<Record<string, any>> {
  validateSnapshot(snapshot);
  return database.transaction(async trx => {
    const now = Date.now();
    await trx('orders').insert({
      shopify_id: snapshot.shopify_id,
      public_ref: `LL-${randomBytes(8).toString('hex').toUpperCase()}`,
      created_at: snapshot.created_at,
      updated_at: snapshot.updated_at,
      financial_status: snapshot.financial_status,
      sync_at: now,
    }).onConflict('shopify_id').ignore();
    const order = await trx('orders').where({ shopify_id: snapshot.shopify_id }).forUpdate().first();
    if (!order) throw new LedgerError('The order could not be created.', 'order_missing', 409);
    if (snapshot.updated_at < Number(order.updated_at)) return order;

    const codes = [...new Set(snapshot.discount_codes.map(code => code.trim().toUpperCase()))];
    const matches = codes.length ? await trx('affiliate_codes as c')
      .join('affiliates as a', 'a.id', 'c.affiliate_id')
      .whereIn('c.code', codes).select('c.affiliate_id', 'c.code', 'a.commission_bps').orderBy('c.code') : [];
    const affiliateIds = new Set(matches.map(row => Number(row.affiliate_id)));
    let reason = snapshot.review_reason ?? '';
    let affiliateId = order.affiliate_id == null ? null : Number(order.affiliate_id);
    let code = order.code || '';
    let rateBps = Number(order.commission_bps);
    if (affiliateIds.size > 1) {
      reason = 'Multiple affiliate codes require review.';
    } else if (affiliateIds.size === 1) {
      const matched = matches[0];
      if (affiliateId !== null && affiliateId !== Number(matched.affiliate_id)) {
        reason = 'Affiliate changed after initial attribution; review required.';
      } else if (affiliateId === null) {
        affiliateId = Number(matched.affiliate_id);
        code = matched.code;
        rateBps = Number(matched.commission_bps);
      }
    } else if (affiliateId !== null) {
      reason = 'Previously attributed affiliate code is no longer present.';
    }

    if (snapshot.test) reason = 'Test order: excluded from earnings.';
    if (snapshot.currency !== 'USD') reason = 'Non-USD order: manual currency review required.';
    reason = String(reason).slice(0, 500);

    const paidAt = order.paid_at == null
      ? (snapshot.paid_at ?? (PAID_STATUSES.has(snapshot.financial_status) ? now : null))
      : Number(order.paid_at);
    const target = affiliateId !== null && !reason && !snapshot.cancelled && PAID_STATUSES.has(snapshot.financial_status)
      ? commissionCents(snapshot.eligible_cents, rateBps) : 0;
    if (affiliateId !== null) {
      const affiliate = await trx('affiliates').where({ id: affiliateId }).forUpdate().first();
      if (!affiliate) throw new LedgerError('The attributed affiliate no longer exists.', 'affiliate_missing', 409);
      const totals = await trx('commission_entries').where({ order_id: order.id }).sum({ amount: 'amount_cents' }).first();
      const current = sumCents(totals?.amount);
      const delta = sumCents(target - current);
      if (delta !== 0) {
        const paidBefore = await trx('commission_entries').where({ order_id: order.id }).whereNotNull('payout_id').first('id');
        const availableAt = delta < 0 && paidBefore ? now : (paidAt ?? now) + config.commissionHoldDays * DAY_MS;
        await trx('commission_entries').insert({
          affiliate_id: affiliateId,
          order_id: order.id,
          amount_cents: delta,
          available_at: availableAt,
          reason: current === 0 ? 'Order commission' : 'Order adjustment',
          created_at: now,
        });
      }
    }

    const changes = {
      demo: Boolean(order.demo || snapshot.demo), name: snapshot.name ?? '', currency: snapshot.currency, affiliate_id: affiliateId, code,
      created_at: snapshot.created_at, updated_at: snapshot.updated_at, paid_at: paidAt,
      financial_status: snapshot.financial_status, eligible_cents: snapshot.eligible_cents,
      total_cents: snapshot.total_cents, cancelled: !!snapshot.cancelled, test: !!snapshot.test,
      items: JSON.stringify(snapshot.items ?? []), target_commission_cents: target,
      commission_bps: rateBps, review_reason: reason, sync_at: now,
    };
    await trx('orders').where({ id: order.id }).update(changes);
    return { ...order, ...changes };
  });
}

function payableEntries(database: Database, affiliateId: number, now: number) {
  return database('commission_entries as e').join('orders as o', 'o.id', 'e.order_id')
    .where('e.affiliate_id', affiliateId).whereNull('e.payout_id').where('e.available_at', '<=', now)
    .where(builder => builder.where('o.review_reason', '').orWhere('e.amount_cents', '<', 0));
}

export async function balance(affiliateId: number, database: Database = db): Promise<CommissionBalance> {
  safeInteger(affiliateId, 'Affiliate ID', 1);
  const [earnedResult, paidResult, availableResult, adjustmentsResult] = await Promise.all([
    database('commission_entries').where({ affiliate_id: affiliateId }).sum({ amount: 'amount_cents' }).first(),
    database('payouts').where({ affiliate_id: affiliateId }).sum({ amount: 'amount_cents' }).first(),
    payableEntries(database, affiliateId, Date.now()).sum({ amount: 'e.amount_cents' }).first(),
    database('commission_entries').where({ affiliate_id: affiliateId }).where('amount_cents', '<', 0).sum({ amount: 'amount_cents' }).first(),
  ]);
  const earned = sumCents(earnedResult?.amount);
  const paid = sumCents(paidResult?.amount);
  const available = sumCents(availableResult?.amount);
  return {
    earned_cents: earned,
    pending_cents: sumCents(earned - paid - available),
    available_cents: available,
    paid_cents: paid,
    adjustments_cents: sumCents(adjustmentsResult?.amount),
  };
}

/** Record an already completed transfer. This function never sends money. */
export async function recordPayout(input: RecordPayoutInput, database: Database = db): Promise<Record<string, any>> {
  safeInteger(input.affiliateId, 'Affiliate ID', 1);
  safeInteger(input.actorId, 'Administrator ID', 1);
  const reference = typeof input.reference === 'string' ? input.reference.trim() : '';
  if (!reference || reference.length > 150 || /[\r\n\u0000]/.test(reference)) {
    throw new LedgerError('Enter the payment provider transaction reference (up to 150 characters).', 'invalid_reference');
  }
  if (!Number.isSafeInteger(input.expectedCents) || input.expectedCents <= 0 ||
      typeof input.destinationFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(input.destinationFingerprint)) {
    throw new LedgerError('Review the current amount and payout destination before recording.', 'review_required');
  }

  return database.transaction(async trx => {
    const actor = await trx('users').where({ id: input.actorId }).first();
    if (!actor?.is_admin || !actor.active) {
      throw new LedgerError('Only active administrators may record payouts.', 'forbidden', 403);
    }
    const shopifyDisabled = await trx('sync_state').where({ key: 'shopify_disabled' }).first();
    if (shopifyDisabled?.value === 'uninstalled') {
      throw new LedgerError('Reconnect Shopify and refresh order status before recording payouts.', 'shopify_disconnected', 409);
    }
    const affiliate = await trx('affiliates').where({ id: input.affiliateId }).forUpdate().first();
    if (!affiliate) throw new LedgerError('The affiliate does not exist.', 'affiliate_missing', 404);
    if (!affiliate.active) throw new LedgerError('Activate the affiliate before recording a payout.', 'affiliate_inactive');
    if (fingerprint(affiliate.encrypted_profile || '') !== input.destinationFingerprint) {
      throw new LedgerError('Payout preferences changed. Verify the transferred destination before recording.', 'destination_changed', 409);
    }
    if (await trx('payouts').where({ reference }).first('id')) {
      throw new LedgerError('This payment reference has already been recorded.', 'duplicate_reference', 409);
    }

    // Collection revision checks serialize this decision with order reconciliation and other payouts.
    const eligible = await payableEntries(trx, input.affiliateId, Date.now()).select('e.id');
    const ids = eligible.map(row => Number(row.id));
    const entries = ids.length
      ? await trx('commission_entries').whereIn('id', ids).forUpdate().select('id', 'amount_cents', 'order_id') : [];
    const sourceOrders = await trx('orders').whereIn('id', entries.map(entry => entry.order_id)).select('demo');
    const demoCount = sourceOrders.filter(order => order.demo === true).length;
    if (demoCount && demoCount !== sourceOrders.length) throw new LedgerError('Demo and real commissions cannot be paid together. Remove the demo walkthrough data before recording a real payment.', 'mixed_demo_balance');
    const demo = demoCount > 0;
    if (Boolean(input.simulation) !== demo) throw new LedgerError('The payout type changed. Refresh and review whether this is a simulation.', 'payout_type_changed');
    if (demo && !reference.startsWith('DEMO-')) throw new LedgerError('Use a DEMO- reference for a simulated payout.', 'demo_reference');
    const amount = entries.reduce((total, entry) => sumCents(total + sumCents(entry.amount_cents)), 0);
    if (amount <= 0) throw new LedgerError('There is no positive available balance to pay.', 'no_balance');
    if (amount !== input.expectedCents) {
      throw new LedgerError('The available balance changed. Refresh and verify the transferred amount before recording.', 'amount_changed', 409);
    }
    const profile: Record<string, unknown> = demo ? {payout_method:'simulation',simulation:'No transfer — demo only'} : decrypt<Record<string, unknown>>(affiliate.encrypted_profile || '');
    const method = profile.payout_method;
    if (!demo && ((method !== 'paypal' && method !== 'venmo') || typeof profile[method as string] !== 'string' || !profile[method as string])) {
      throw new LedgerError('The affiliate must set a valid payout method first.', 'destination_missing');
    }
    const now = Date.now();
    const payout = {
      demo, affiliate_id: input.affiliateId, amount_cents: amount, currency: 'USD', reference,
      encrypted_destination: encrypt({ method, destination: profile[method as string] }),
      recorded_by: input.actorId, paid_at: now, entry_ids: ids,
    };
    let payoutId: number;
    try {
      const inserted = await trx('payouts').insert(payout);
      payoutId = Number(inserted[0]);
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === 'STORE_DUPLICATE') {
        throw new LedgerError('This payment reference has already been recorded.', 'duplicate_reference', 409);
      }
      throw error;
    }
    // The immutable payout manifest settles these entry IDs atomically; ledger rows are unchanged.
    await trx('audit_events').insert({
      actor_id: input.actorId, event: demo ? 'demo_payout_recorded' : 'payout_recorded', object_id: String(payoutId),
      detail: `${amount} USD cents; affiliate ${input.affiliateId}`, created_at: now,
    });
    return { id: payoutId, ...payout };
  });
}
