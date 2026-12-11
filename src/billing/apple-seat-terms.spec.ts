import { seatTerm, seatTerms } from './apple-seat-terms';

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const iso = (x: Date) => x.toISOString().slice(0, 10);

describe('Apple seat terms (D3): offered only inside the store’s paid coverage', () => {
  it('the docs/128 example: store paid to 15 Mar, on 10 Feb only the 1-month seat fits', () => {
    const terms = seatTerms(d('2027-02-10'), d('2027-03-15'));
    expect(terms.map((t) => [t.months, iso(t.startsAt), iso(t.endsAt), t.eligible])).toEqual([
      [1, '2027-02-10', '2027-03-10', true],
      [3, '2027-02-10', '2027-05-10', false],
      [12, '2027-02-10', '2028-02-10', false],
    ]);
    expect(terms[1].reason).toBe('store_renewal_required');
    expect(terms[0].reason).toBeNull();
  });

  it('a term ending exactly at the coverage end fits; one instant later does not', () => {
    expect(seatTerm(1, d('2027-01-10'), d('2027-02-10')).eligible).toBe(true);
    expect(seatTerm(1, d('2027-01-10'), new Date(d('2027-02-10').getTime() - 1)).eligible).toBe(false);
  });

  it('no paid coverage (trial, grant, Sandbox only, or none) offers nothing', () => {
    expect(seatTerms(d('2027-01-10'), null).every((t) => !t.eligible && t.reason === 'store_renewal_required')).toBe(true);
  });

  it('coverage already ended offers nothing', () => {
    expect(seatTerms(d('2027-04-01'), d('2027-03-15')).some((t) => t.eligible)).toBe(false);
  });

  it('dates follow calendar months, the day clamped to the month’s end', () => {
    const t = seatTerm(1, d('2027-01-31'), d('2027-12-31'));
    expect(iso(t.endsAt)).toBe('2027-02-28');
    expect(t.startsAt.toISOString()).toBe('2027-01-31T00:00:00.000Z');
  });

  it('a 12-month seat needs 12 months of coverage', () => {
    expect(seatTerm(12, d('2027-01-10'), d('2028-01-10')).eligible).toBe(true);
    expect(seatTerm(12, d('2027-01-10'), d('2028-01-09')).eligible).toBe(false);
  });

  it('a cap (Sandbox on the production server) shortens the term to the cap; the same containment rule applies', () => {
    const cap = new Date(d('2027-01-10').getTime() + 14 * 86_400_000);
    const t = seatTerm(1, d('2027-01-10'), cap, cap);
    expect([iso(t.endsAt), t.eligible]).toEqual(['2027-01-24', true]);
    expect(seatTerm(1, d('2027-01-10'), d('2027-01-20'), cap).eligible).toBe(false);
  });
});
