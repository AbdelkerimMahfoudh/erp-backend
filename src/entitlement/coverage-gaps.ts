/**
 * D5 Option 1 (owner, 2026-12-10; docs/130): pure interval arithmetic for Apple refunds and their reversals. Exact
 * milliseconds throughout; readable dates are the reader's concern.
 *
 * - A refund at `r` removes every live piece of the refunded term from `r` on (`cut`). The removed pieces become
 *   uncovered gaps; a gap reaching the store's paid end shortens that end instead (`addGaps`).
 * - A reversal at `v` restores exactly the removed duration from `v` on: uncovered gaps first, in order, then after
 *   the paid end (`fill`). Other terms are never moved: only uncovered time is used.
 */
export interface Span {
  startsAt: Date;
  endsAt: Date;
}

const ms = (d: Date) => d.getTime();
const span = (a: number, b: number): Span => ({ startsAt: new Date(a), endsAt: new Date(b) });

/** Cuts live pieces at `r`: what stays, what is removed, and the removed duration. A piece not yet started is removed whole. */
export function cut(pieces: Span[], r: Date): { kept: Span[]; removed: Span[]; removedMs: number; cutAt: Date[] } {
  const kept: Span[] = [];
  const removed: Span[] = [];
  const cutAt: Date[] = [];
  let removedMs = 0;
  for (const p of pieces) {
    const s = ms(p.startsAt);
    const e = ms(p.endsAt);
    const at = Math.min(e, Math.max(s, ms(r)));
    cutAt.push(new Date(at));
    if (at > s) kept.push(span(s, at));
    if (e > at) {
      removed.push(span(at, e));
      removedMs += e - at;
    }
  }
  return { kept, removed, removedMs, cutAt };
}

/** Merges spans that touch or overlap; sorted. */
export function merge(spans: Span[]): Span[] {
  const sorted = spans.filter((x) => ms(x.endsAt) > ms(x.startsAt)).sort((a, b) => ms(a.startsAt) - ms(b.startsAt));
  const out: Span[] = [];
  for (const x of sorted) {
    const last = out[out.length - 1];
    if (last && ms(x.startsAt) <= ms(last.endsAt)) {
      if (ms(x.endsAt) > ms(last.endsAt)) last.endsAt = x.endsAt;
    } else out.push({ ...x });
  }
  return out;
}

/** Adds removed spans as gaps. Gaps reaching the paid end shorten it; nothing is ever uncovered past the paid end. */
export function addGaps(gaps: Span[], paidUntil: Date | null, removed: Span[]): { gaps: Span[]; paidUntil: Date | null } {
  if (!paidUntil) return { gaps: [], paidUntil };
  let end = ms(paidUntil);
  const all = merge([...gaps, ...removed].map((g) => span(ms(g.startsAt), Math.min(ms(g.endsAt), end))));
  while (all.length && ms(all[all.length - 1].endsAt) >= end) end = Math.min(end, ms(all.pop()!.startsAt));
  return { gaps: all, paidUntil: new Date(end) };
}

/**
 * Restores `owedMs` from `from`: inside the uncovered gaps after `from`, in order, then from the paid end (or `from`,
 * if later). Returns the restored segments, the gaps left, and the new paid end.
 */
export function fill(owedMs: number, from: Date, gaps: Span[], paidUntil: Date | null): { segments: Span[]; gaps: Span[]; paidUntil: Date } {
  let rest = owedMs;
  let cursor = ms(from);
  const segments: Span[] = [];
  const left: Span[] = [];
  for (const g of merge(gaps)) {
    const gs = ms(g.startsAt);
    const ge = ms(g.endsAt);
    const start = Math.max(gs, cursor);
    if (rest <= 0 || ge <= start) {
      left.push(g);
      continue;
    }
    const take = Math.min(rest, ge - start);
    if (start > gs) left.push(span(gs, start));
    segments.push(span(start, start + take));
    if (start + take < ge) left.push(span(start + take, ge));
    rest -= take;
    cursor = start + take;
  }
  let end = paidUntil ? ms(paidUntil) : ms(from);
  if (rest > 0) {
    const start = Math.max(end, ms(from));
    // Time between an expired paid end and the reversal stays uncovered: it is past, and was never owed.
    segments.push(span(start, start + rest));
    end = start + rest;
  }
  return { segments: merge(segments), gaps: left, paidUntil: new Date(end) };
}

/** The covered intervals from `now` to the paid end, split around gaps: what the Owner is shown. */
export function coveredFrom(now: Date, paidUntil: Date | null, gaps: Span[]): Span[] {
  if (!paidUntil || ms(paidUntil) <= ms(now)) return [];
  const out: Span[] = [];
  let cursor = ms(now);
  for (const g of merge(gaps)) {
    if (ms(g.endsAt) <= cursor) continue;
    if (ms(g.startsAt) > cursor) out.push(span(cursor, Math.min(ms(g.startsAt), ms(paidUntil))));
    cursor = Math.max(cursor, ms(g.endsAt));
  }
  if (cursor < ms(paidUntil)) out.push(span(cursor, ms(paidUntil)));
  return out;
}

/** True when `at` falls inside a gap. */
export function inGap(at: Date, gaps: Span[]): boolean {
  return gaps.some((g) => ms(at) >= ms(g.startsAt) && ms(at) < ms(g.endsAt));
}
