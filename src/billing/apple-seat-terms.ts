import { addMonths } from '../entitlement/branch-rules';
import { OFFER_MONTHS, type OfferMonths } from './period-offers';

/**
 * Extra seats bought through Apple (decision D3, settled 2026-12-09; docs/127 §4, docs/128).
 *
 * - One seat per purchase, with its own term: it starts when it is bought and runs for the product's months.
 * - A duration is offered only when the store's remaining **paid** coverage contains the seat's entire term
 *   (`endsAt <= paidUntil`). A trial, a grant or Sandbox access is not paid coverage.
 * - Otherwise the Owner must renew the store first.
 *
 * The same function decides the screen's offer and the server's refusal, so the two cannot disagree.
 */
export interface SeatTerm {
  months: OfferMonths;
  startsAt: Date;
  endsAt: Date;
  eligible: boolean;
  /** Why not, when not eligible. */
  reason: 'store_renewal_required' | null;
}

/**
 * `cap`: a Sandbox seat on the production server (App Review) is capped like the store's own Sandbox access
 * (`APPLE_SANDBOX_MAX_DAYS`), so the same rule — the whole term inside the coverage — holds inside Sandbox access.
 */
export function seatTerm(months: OfferMonths, startsAt: Date, paidUntil: Date | null, cap: Date | null = null): SeatTerm {
  const full = addMonths(startsAt, months);
  const endsAt = cap && cap < full ? cap : full;
  const eligible = !!paidUntil && endsAt.getTime() <= paidUntil.getTime();
  return { months, startsAt, endsAt, eligible, reason: eligible ? null : 'store_renewal_required' };
}

/** Every seat duration, each with its exact dates and whether it fits. */
export function seatTerms(now: Date, paidUntil: Date | null, cap: Date | null = null): SeatTerm[] {
  return OFFER_MONTHS.map((m) => seatTerm(m, now, paidUntil, cap));
}
