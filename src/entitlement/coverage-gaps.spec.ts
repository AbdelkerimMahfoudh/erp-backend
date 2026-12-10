import { addGaps, coveredFrom, cut, fill, inGap, type Span } from './coverage-gaps';

const d = (s: string) => new Date(s.length === 10 ? s + 'T00:00:00.000Z' : s);
const sp = (a: string, b: string): Span => ({ startsAt: d(a), endsAt: d(b) });
const iso = (x: Span[]) => x.map((s) => `${s.startsAt.toISOString().slice(0, 10)}→${s.endsAt.toISOString().slice(0, 10)}`);
const DAY = 86_400_000;

describe('D5 Option 1 — refund cuts, reversal fills (docs/130)', () => {
  it('E1: refunded before its start, reversed 10 Feb: 80 days in the gap, 9 after the Bankily month', () => {
    // Paid to 1 Feb; T_A Apple 1 Feb → 1 May; T_B Bankily 1 May → 1 Jun.
    const c = cut([sp('2027-02-01', '2027-05-01')], d('2027-01-25'));
    expect(c.removedMs).toBe(89 * DAY);
    const g = addGaps([], d('2027-06-01'), c.removed);
    expect([iso(g.gaps), g.paidUntil!.toISOString()]).toEqual([['2027-02-01→2027-05-01'], '2027-06-01T00:00:00.000Z']);
    const f = fill(c.removedMs, d('2027-02-10'), g.gaps, g.paidUntil);
    expect(iso(f.segments)).toEqual(['2027-02-10→2027-05-01', '2027-06-01→2027-06-10']);
    expect(iso(f.gaps)).toEqual(['2027-02-01→2027-02-10']); // past and never owed: the refund stood then
    expect(f.paidUntil.toISOString().slice(0, 10)).toBe('2027-06-10');
    expect(coveredFrom(d('2027-02-10'), f.paidUntil, f.gaps).length).toBe(1);
  });

  it('E2: refunded during the term keeps the used part; 65 days owed', () => {
    const c = cut([sp('2027-02-01', '2027-05-01')], d('2027-02-25'));
    expect([iso(c.kept), c.removedMs / DAY]).toEqual([['2027-02-01→2027-02-25'], 65]);
    const g = addGaps([], d('2027-06-01'), c.removed);
    const f = fill(c.removedMs, d('2027-03-10'), g.gaps, g.paidUntil);
    expect(iso(f.segments)).toEqual(['2027-03-10→2027-05-01', '2027-06-01→2027-06-14']);
  });

  it('a refund of the last term shortens the paid end instead of leaving a gap', () => {
    const c = cut([sp('2027-05-01', '2027-06-01')], d('2027-05-11'));
    const g = addGaps([], d('2027-06-01'), c.removed);
    expect([g.gaps, g.paidUntil!.toISOString().slice(0, 10)]).toEqual([[], '2027-05-11']);
  });

  it('E5 month end: 28-day term restored as 23 + 5 days, never as a calendar month', () => {
    const c = cut([sp('2027-01-31', '2027-02-28')], d('2027-01-20'));
    expect(c.removedMs).toBe(28 * DAY);
    const g = addGaps([], d('2027-03-28'), c.removed);
    const f = fill(c.removedMs, d('2027-02-05'), g.gaps, g.paidUntil);
    expect(iso(f.segments)).toEqual(['2027-02-05→2027-02-28', '2027-03-28→2027-04-02']);
  });

  it('E6 leap year: 14 days from 15 Feb 2028 restored after the Sedad term, 29 May → 12 Jun 2028', () => {
    const c = cut([sp('2028-01-31', '2028-02-29')], d('2028-02-15'));
    expect(c.removedMs).toBe(14 * DAY);
    const g = addGaps([], d('2028-05-29'), c.removed);
    expect(iso(g.gaps)).toEqual(['2028-02-15→2028-02-29']);
    expect(inGap(d('2028-02-20'), g.gaps)).toBe(true);
    const f = fill(c.removedMs, d('2028-03-01'), g.gaps, g.paidUntil);
    expect(iso(f.segments)).toEqual(['2028-05-29→2028-06-12']);
  });

  it('a reversal after the paid end has passed restores from the reversal, not from the old end', () => {
    const f = fill(10 * DAY, d('2027-07-01'), [], d('2027-06-01'));
    expect(iso(f.segments)).toEqual(['2027-07-01→2027-07-11']);
  });

  it('exact timestamps: a refund at 14:30 removes to the millisecond', () => {
    const c = cut([sp('2027-02-01', '2027-03-01')], d('2027-02-10T14:30:00.000Z'));
    expect(c.removedMs).toBe(19 * DAY - 14.5 * 3_600_000);
    const f = fill(c.removedMs, d('2027-02-12T09:00:00.000Z'), addGaps([], d('2027-03-01'), c.removed).gaps, d('2027-02-10T14:30:00.000Z'));
    expect(f.segments[0].endsAt.getTime() - f.segments[0].startsAt.getTime()).toBe(c.removedMs);
  });

  it('second cycle: the restored segments are cut and restored again, the total never grows', () => {
    const c1 = cut([sp('2027-02-01', '2027-05-01')], d('2027-01-25'));
    const g1 = addGaps([], d('2027-06-01'), c1.removed);
    const f1 = fill(c1.removedMs, d('2027-02-10'), g1.gaps, g1.paidUntil);
    const c2 = cut(f1.segments, d('2027-03-01'));
    expect(c2.removedMs).toBe(c1.removedMs - 19 * DAY); // used 10 Feb → 1 Mar
    const g2 = addGaps(f1.gaps, f1.paidUntil, c2.removed);
    expect(g2.paidUntil!.toISOString().slice(0, 10)).toBe('2027-06-01');
    const f2 = fill(c2.removedMs, d('2027-03-20'), g2.gaps, g2.paidUntil);
    expect(iso(f2.segments)).toEqual(['2027-03-20→2027-05-01', '2027-06-01→2027-06-29']);
    expect(f2.segments.reduce((n, s) => n + s.endsAt.getTime() - s.startsAt.getTime(), 0)).toBe(c2.removedMs);
  });

  it('coveredFrom splits around a gap; never one continuous range across it', () => {
    expect(iso(coveredFrom(d('2027-01-25'), d('2027-06-01'), [sp('2027-02-01', '2027-05-01')]))).toEqual(['2027-01-25→2027-02-01', '2027-05-01→2027-06-01']);
  });
});
