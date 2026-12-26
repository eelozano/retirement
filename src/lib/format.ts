const wholeCurrency = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 0,
});

const compactCurrency = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  notation: "compact",
  maximumFractionDigits: 1,
});

export function currency(value: number): string {
  return wholeCurrency.format(value);
}

const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

/** A stored `YearMonth` as prose: `{ year: 2026, month: 9 }` → "Sep 2026". */
export function yearMonth(value: { year: number; month: number }): string {
  return `${SHORT_MONTHS[value.month - 1] ?? value.month} ${value.year}`;
}

/** A figure that prints as $0 is zero: without this a hair below it reads
 * "-$0". For a figure that may be negative. */
export function unsignedZero(value: number): number {
  return Math.abs(value) < 0.5 ? 0 : value;
}

/** Dollars and cents, for a rate per dollar: "$1.63", "-$0.50". */
export function currencyCents(value: number): string {
  const cents = Math.abs(value).toFixed(2);
  return `${value < 0 && Number(cents) !== 0 ? "-" : ""}$${cents}`;
}

/** $1.3M-style figure for stat tiles and axis ticks. */
export function currencyCompact(value: number): string {
  return compactCurrency.format(value);
}

// A `.nan` or an empty value in a plan file arrives here as `null`, which
// arithmetic reads as 0. Shown as 0, a field would store it on the way past
// and clear the message saying a number is needed (#228).

/** Stored decimal rate (0.025) → display percent string ("2.5"), or empty
 * when there is no number. */
export function rateToPercent(rate: number): string {
  return Number.isFinite(rate) ? String(Math.round(rate * 10000) / 100) : "";
}

/** A yearly figure per month, to the cent, or `NaN` when there is no number. */
export function perMonth(annual: number): number {
  return Number.isFinite(annual) ? Math.round((annual / 12) * 100) / 100 : Number.NaN;
}

/** Display percent (2.5) → stored decimal rate (0.025). */
export function percentToRate(percent: number): number {
  return percent / 100;
}

/**
 * Stored decimal rate (0.025) → a display percent ("2.5%"), with a true minus
 * sign rather than a hyphen so a negative return reads as a number and not as
 * a list dash.
 */
export function ratePercent(rate: number, decimals = 1): string {
  const rounded = (rate * 100).toFixed(decimals);
  // Rounding can land on "-0.0"; a signed zero is noise, not information.
  if (Number(rounded) === 0) return `${(0).toFixed(decimals)}%`;
  return rounded.startsWith("-") ? `−${rounded.slice(1)}%` : `${rounded}%`;
}

/**
 * A Monte Carlo success rate at the precision its sample supports, and the
 * margin that says how much that is.
 *
 * A rate measured from N paths carries sampling error of roughly `margin`, so
 * printing a first decimal when the margin is half a point wide advertises
 * precision that isn't there. Below half a point the decimal is meaningful
 * and is kept.
 *
 * Shared by the headline tile and the scenario comparison table so a rate
 * never reads at two precisions on two screens.
 */
export function successPercent(rate: number, margin: number | null): string {
  const value = rate * 100;
  const decimals = marginDecimals(margin);
  // Round toward the honest side: 99.96% should not read as 100%.
  if (value >= 100 - 0.5 * 10 ** -decimals && value < 100) {
    return `${(100 - 10 ** -decimals).toFixed(decimals)}%`;
  }
  return `${value.toFixed(decimals)}%`;
}

/** The ± that follows a success rate, at the same precision as the rate. */
export function successMarginPercent(margin: number): string {
  const value = (margin * 100).toFixed(marginDecimals(margin));
  // Only exactly one point is singular — "±0.4 pts" is right, "±1 pts" isn't.
  return `±${value} ${value === "1" ? "pt" : "pts"}`;
}

/**
 * A difference between two success rates, in percentage points — the
 * comparison table's "vs. base" column.
 *
 * Takes the row's own `margin` only to borrow its precision, not to print it:
 * scenarios in a batch share a seed, so the difference is measured against
 * the same draws and is sharper than either rate's margin implies. See
 * `ComparisonSummaryRow.successDeltaVsBase`.
 */
export function successPointsDelta(delta: number, margin: number | null): string {
  const decimals = marginDecimals(margin);
  const points = (delta * 100).toFixed(decimals);
  // A signed zero is noise; a true minus sign keeps a negative reading as a
  // number rather than a list dash, as `ratePercent` does.
  if (Number(points) === 0) return `${(0).toFixed(decimals)} pts`;
  const magnitude = points.replace("-", "");
  const unit = magnitude === "1" ? "pt" : "pts";
  return points.startsWith("-") ? `−${magnitude} ${unit}` : `+${points} ${unit}`;
}

/** Whole points once the margin is half a point or wider, else one decimal. */
function marginDecimals(margin: number | null): number {
  return (margin ?? 0) * 100 >= 0.5 ? 0 : 1;
}
