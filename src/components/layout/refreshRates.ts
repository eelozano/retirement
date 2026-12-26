import { oneTimeMonth, oneTimeName } from "../../lib/accountContribution";
import type { RateTarget } from "../../lib/api";
import { boundaryPhrase, boundaryResolvedDate } from "../../lib/streamBoundary";
import type { GrowthRule } from "../../types/generated/GrowthRule";
import type { Plan } from "../../types/generated/Plan";
import type { YearMonth } from "../../types/generated/YearMonth";

// Which figures in a scenario are **rates**, and what an untouched one means
// once the projection's start has moved (#111).
//
// A rate is a figure stated in start dollars: a salary, a spending figure, a
// flat or one-time contribution amount. Nothing about it changes when the
// household refreshes, and that is exactly the problem — $150,000 that meant
// January dollars now means December dollars, which is about 2% less at the
// default inflation. So the Refresh screen lists every one of them and the
// user keeps, grows, or retypes it. Keep is the default: raises are discrete,
// and typing the new figure is the honest act.
//
// Some listed figures are not re-stated by the move at all: a flat amount, and
// a pension not yet paying. The engine pays the same dollars for those wherever
// the plan starts, so they are kept or retyped and never grown (#279) — see
// `fixedReason`.
//
// What is *not* listed is intent, which is not denominated in dollars of any
// month and so cannot go stale: a percent of salary, a federal maximum, a
// step-up, a claiming age, an allocation.

/** One dollar figure the Refresh screen lists. */
export interface RateEntry {
  /** Stable across renders and unique within a plan — React key and the id
   * the screen's per-row state is held under. */
  key: string;
  /** What the backend is told to change. */
  target: RateTarget;
  label: string;
  /** Where the figure lives, for the reader who has two "Salary" rows. */
  detail: string;
  /** The figure as stored, in the *old* start's dollars. */
  amount: number;
  growth: GrowthRule;
  /** The month of a pension's first payment, which its amount is quoted at.
   * `null` for everything else, and for a pension that starts with the plan,
   * whose amount is in start dollars like any other stream's. */
  firstPayment: YearMonth | null;
}

/** Person's name, or the household, for a row's `detail` line. */
function ownerName(plan: Plan, owner: string | null): string {
  if (owner === null) return "Household";
  return plan.people.find((p) => p.id === owner)?.name ?? owner;
}

/**
 * Every start-dollar figure in `plan`, in the order the screen shows them:
 * income and expense streams first — the salary and the spending figure are
 * what a household actually re-reads — then each account's flat and one-time
 * contributions.
 *
 * Percent-of-salary and federal-maximum entries are deliberately absent.
 * They have no dollar figure to re-affirm: a percentage rides the salary it
 * is a percentage of, and the statutory maximum is the engine's to index.
 */
export function listRates(plan: Plan): RateEntry[] {
  const rates: RateEntry[] = plan.streams.map((stream) => ({
    key: `stream:${stream.id}`,
    target: { Stream: { id: stream.id } },
    label: stream.name,
    detail: `${stream.direction === "Income" ? "Income" : "Spending"} · ${ownerName(
      plan,
      stream.owner,
    )}`,
    amount: stream.annual_amount,
    growth: stream.growth,
    firstPayment:
      stream.kind === "Pension"
        ? typeof stream.start === "object" && "Date" in stream.start
          ? stream.start.Date
          : (boundaryResolvedDate(stream.start, plan) ?? null)
        : null,
  }));

  for (const account of plan.accounts) {
    for (const entry of account.contributions) {
      // A tagged union whose other arms are bare strings, so narrow on the
      // shape before reaching for the tag.
      if (typeof entry.rule === "string" || !("FlatAmount" in entry.rule)) continue;
      const window = `${boundaryPhrase(entry.start, plan)} to ${boundaryPhrase(entry.end, plan)}`;
      const name = entry.name.trim();
      rates.push({
        key: `contribution:${account.id}:${entry.id}`,
        target: { Contribution: { account: account.id, id: entry.id } },
        // A named entry is called what the household called it, and an
        // unnamed one by where its money goes. Either way the window is in
        // the detail: an account can hold several, and it tells them apart.
        label: name || `Into ${account.name}`,
        detail: name
          ? `Into ${account.name} · ${window}`
          : `${ownerName(plan, account.owner)} · ${window}`,
        amount: entry.rule.FlatAmount.amount,
        growth: entry.rule.FlatAmount.growth,
        firstPayment: null,
      });
    }
    // A sale price or an inheritance is exactly the kind of figure a sitting
    // re-estimates, and one in today's dollars is re-stated by the move like
    // any other.
    for (const entry of account.one_time_contributions) {
      rates.push({
        key: `one-time:${account.id}:${entry.id}`,
        target: { OneTimeContribution: { account: account.id, id: entry.id } },
        label: oneTimeName(entry),
        detail: `One-time · into ${account.name} · ${boundaryPhrase(entry.date, plan)}`,
        amount: entry.amount,
        growth: entry.growth,
        firstPayment: null,
      });
    }
  }
  return rates;
}

/**
 * Why the engine pays the same dollars for this figure when the plan starts in
 * `start` as it did before, or `null` when moving the start re-states it. A
 * fixed figure has lost no purchasing power to the move, and growing it would
 * only raise it.
 *
 * - `flat`: it doesn't grow ("Nothing (flat)", a pension with no COLA, a rate
 *   of zero), so the stored number is the number paid.
 * - `unpaid-pension`: its amount is the first payment and its COLA counts from
 *   there, not from the plan's start (`sim::growth_anchor`). Once in payment
 *   it is in start dollars like any other stream.
 */
export function fixedReason(
  rate: RateEntry,
  start: YearMonth,
): "flat" | "unpaid-pension" | null {
  const { growth, firstPayment } = rate;
  if (growth === "None" || (typeof growth === "object" && growth.Fixed === 0)) {
    return "flat";
  }
  if (firstPayment && monthIndex(firstPayment) >= monthIndex(start)) {
    return "unpaid-pension";
  }
  return null;
}

/**
 * The other scenarios a changed figure can be copied into: those holding the
 * same amount for the same entry — the backend checks that again — and, when
 * the new amount is the old one grown for inflation, only those whose own
 * entry the move re-states. `heldFixed` holds the ones left out for that.
 */
export function siblingsToUpdate(
  rate: RateEntry,
  siblings: Plan[],
  start: YearMonth,
  growing: boolean,
): { matching: Plan[]; heldFixed: Plan[] } {
  const matching: Plan[] = [];
  const heldFixed: Plan[] = [];
  for (const sibling of siblings) {
    const theirs = listRates(sibling).find((r) => r.key === rate.key);
    if (!theirs || theirs.amount !== rate.amount) continue;
    if (growing && fixedReason(theirs, start)) heldFixed.push(sibling);
    else matching.push(sibling);
  }
  return { matching, heldFixed };
}

/**
 * One-time contributions a refresh dated `to` will stop counting: those
 * landing from the balances on file (`from`) up to, but not including, the new
 * start. Either the money has arrived — and belongs in the balances being
 * typed — or the event slipped and needs a later date. The screen names them
 * so that neither happens silently.
 */
export function oneTimeSkippedBy(
  plan: Plan,
  from: YearMonth,
  to: YearMonth,
): { key: string; name: string; account: string; month: YearMonth }[] {
  return plan.accounts.flatMap((account) =>
    account.one_time_contributions.flatMap((entry) => {
      const month = oneTimeMonth(entry, plan);
      if (!month || monthIndex(month) < monthIndex(from)) return [];
      if (monthIndex(month) >= monthIndex(to)) return [];
      return [
        {
          key: `${account.id}:${entry.id}`,
          name: oneTimeName(entry),
          account: account.name,
          month,
        },
      ];
    }),
  );
}

const monthIndex = (m: YearMonth) => m.year * 12 + (m.month - 1);

/** Whole months from `from` to `to`, clamped at zero. */
export function monthsBetween(from: YearMonth, to: YearMonth): number {
  return Math.max(0, monthIndex(to) - monthIndex(from));
}

/**
 * What a figure would have to be, in the new start's dollars, to buy what it
 * bought in the old start's: `amount × (1 + inflation)^(months / 12)`.
 *
 * Inflation, not the figure's own growth rule, because this answers a
 * question about purchasing power rather than about how the engine will grow
 * the figure from here. It is **offered, never applied** — the screen shows
 * it beside the figure and the user decides.
 *
 * Rounded to the dollar: this is a number a person is choosing to write
 * down, and the cents of a compounding calculation are noise in it.
 */
export function grownRate(amount: number, inflation: number, months: number): number {
  return Math.round(amount * (1 + inflation) ** (months / 12));
}

/**
 * The months a refresh may be dated: from the household's current `as_of`
 * (a refresh never moves the start backwards) through `now` (balances cannot
 * be read for a month that has not happened), newest first so the default —
 * this month — is the first option.
 *
 * A clock behind the stored `as_of` still yields one option, the `as_of`
 * itself, rather than an empty picker.
 */
export function refreshMonths(asOf: YearMonth, now: Date): YearMonth[] {
  const current: YearMonth = { year: now.getFullYear(), month: now.getMonth() + 1 };
  const months: YearMonth[] = [];
  for (let i = 0; i <= monthsBetween(asOf, current); i++) {
    const index = monthIndex(asOf) + i;
    months.push({ year: Math.floor(index / 12), month: (index % 12) + 1 });
  }
  return months.reverse();
}
