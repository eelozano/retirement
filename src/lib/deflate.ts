// The real-dollar toggle is a division, and which factor it divides by
// depends on what the figure is (#146). The engine emits both: `deflator`,
// the price level at a period's start, and `deflator_end`, at its end.
//
// A flow — income, expenses, taxes, contributions, withdrawals — is money that
// moves at the period's start, grown by the same exponent the start factor
// uses, so it deflates exactly by that. A balance or net worth is a snapshot of the
// period's *end*; dividing it by the start factor would leave a year of
// inflation in it, reading every real balance about 3% high.
//
// Growth is neither, and is not a division at all (#258): see `growthShown`.
//
// Two named functions rather than a field name at each call site, because
// picking the wrong one type-checks and looks plausible on screen.

/** Divisor turning a nominal *flow* into the displayed basis. */
export function flowDivisor(s: { deflator: number }, realDollars: boolean): number {
  return realDollars ? s.deflator : 1;
}

/** Divisor turning a nominal *balance* — an end-of-period figure — into the
 * displayed basis. */
export function balanceDivisor(
  s: { deflator_end: number },
  realDollars: boolean,
): number {
  return realDollars ? s.deflator_end : 1;
}

/** Under half a cent of growth is arithmetic residue, not growth. */
const HALF_A_CENT = 0.005;

/**
 * A period's growth in the displayed basis: every dollar of it in nominal
 * dollars, and in today's dollars only what it added beyond inflation (#258).
 *
 * The engine moves a period's money at its start and grows what is there
 * after that, so `net_worth - growth` is the money that was at work, in
 * start-of-period dollars. Growth above inflation is what that money was worth
 * at the end, less what it was worth at the start, each at its own price
 * level. That is the only figure that closes the sum
 *
 *   opening balance + money in + growth − money out = closing balance
 *
 * when flows are divided by the start factor and balances by the end one: the
 * inflation between the two is taken off growth. It is zero for money earning
 * exactly inflation and below zero for money earning less, and a part-year
 * period needs nothing of its own, since its factors are only its months apart.
 */
export function growthShown(
  s: { growth: number; net_worth: number; deflator: number; deflator_end: number },
  realDollars: boolean,
): number {
  if (!realDollars) return s.growth;
  const atWork = s.net_worth - s.growth;
  const growth = s.net_worth / balanceDivisor(s, true) - atWork / flowDivisor(s, true);
  return Math.abs(growth) < HALF_A_CENT ? 0 : growth;
}

/** What `growthShown` is called. */
export function growthLabel(realDollars: boolean): string {
  return realDollars ? "Growth above inflation" : "Market growth";
}

/** What growth means in each basis, for the help beside it. */
export function growthHelp(realDollars: boolean): string {
  return realDollars
    ? "What your accounts earned beyond keeping up with prices. If prices rise 3% and an account earns 3%, it can buy only what it could before, so this shows zero. Earning less than inflation shows as a negative number."
    : "Every dollar your accounts earned, including the part that only keeps up with rising prices. Switch to Today's $ to see growth above inflation.";
}
