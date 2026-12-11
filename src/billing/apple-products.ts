import type { Activity } from '../entitlement/activity';
import { isOfferMonths, type OfferMonths } from './period-offers';

/**
 * The App Store catalogue (docs/123, decision D1: non-renewing subscriptions). Each product buys one thing for 1, 3
 * or 12 months: one store of one activity, or one extra seat. Product IDs must match App Store Connect exactly.
 *
 *   mr.tsxmr.dukanerp.store.{electronics|agent|both}.{1m|3m|12m}
 *   mr.tsxmr.dukanerp.seat.{1m|3m|12m}
 *
 * Prices live in App Store Connect (price points), never here: the server grants by product, not by amount.
 */
export const APPLE_PRODUCT_PREFIX = 'mr.tsxmr.dukanerp';

export type AppleProduct =
  | { kind: 'store'; activity: Activity; months: OfferMonths }
  | { kind: 'seat'; months: OfferMonths };

const ACTIVITY_SLUG: Readonly<Record<Activity, string>> = { electronics: 'electronics', money_agent: 'agent', both: 'both' };
const SLUG_ACTIVITY: Readonly<Record<string, Activity>> = { electronics: 'electronics', agent: 'money_agent', both: 'both' };

export function storeProductId(activity: Activity, months: OfferMonths): string {
  return `${APPLE_PRODUCT_PREFIX}.store.${ACTIVITY_SLUG[activity]}.${months}m`;
}

export function seatProductId(months: OfferMonths): string {
  return `${APPLE_PRODUCT_PREFIX}.seat.${months}m`;
}

/** What a product ID buys, or null for anything not in the catalogue (refused, never guessed). */
export function parseAppleProduct(productId: string): AppleProduct | null {
  const m = /^mr\.tsxmr\.dukanerp\.(?:store\.(electronics|agent|both)|(seat))\.(1|3|12)m$/.exec(productId);
  if (!m) return null;
  const months = Number(m[3]);
  if (!isOfferMonths(months)) return null;
  return m[2] ? { kind: 'seat', months } : { kind: 'store', activity: SLUG_ACTIVITY[m[1]], months };
}

/** Every product ID, in the order App Store Connect should list them (12 in all). */
export function allAppleProductIds(): string[] {
  const months: OfferMonths[] = [1, 3, 12];
  const activities: Activity[] = ['electronics', 'money_agent', 'both'];
  return [...activities.flatMap((a) => months.map((m) => storeProductId(a, m))), ...months.map(seatProductId)];
}
