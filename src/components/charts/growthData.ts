import { balanceDivisor, flowDivisor, growthShown } from "../../lib/deflate";
import type { PeriodSnapshot } from "../../types/generated/PeriodSnapshot";
import type { Plan } from "../../types/generated/Plan";
import type { Projection } from "../../types/generated/Projection";

// Growth: how much of the money in the accounts the household put there, and
// how much the market made on its own. Four figures per year, on two scales —
// what went in and what grew *this* year, and the running totals of both.
//
// In both kinds of dollars, and in every year, the parts add up (#258):
//
//   opening balance + put in + growth − withdrawn = net worth
//
// so the running totals, less everything withdrawn, are net worth too.
//
// `PeriodSnapshot.growth` is the engine's own dollar figure for what `grow()`
// added each period (#61) — nominal, and already reflecting every account's
// compounding. In today's dollars growth is only what it added beyond
// inflation; `growthShown` says why that is what closes the sum. What went in is
// `contributions + employer_match + one_time_contributions`: the household's
// own deposits, the employer's, and any lump sum from outside the plan — what
// "money that arrived in the accounts" means, even though only the first of
// them passes through household cash.
//
// The running totals open at the starting balance rather than at zero.
// Without it the first year already shows growth outrunning contributions,
// because the balance the household arrived with is doing the work — true,
// and useless as a headline.
//
// Neither total is net of withdrawals, so after retirement they stand above
// the accounts being spent down. `netWorth` and `totalWithdrawn` are carried
// alongside for exactly that reason: the gap that opens between net worth and
// the two totals is the money that has left.
//
// Withdrawals here are net of what went straight back. A required
// distribution the household didn't need is taken out of a pre-tax account and
// invested again the same year: that is money moving between its own accounts,
// neither spent nor newly put in. The year inspector and Cash flow show the
// gross withdrawal, because there it is income the household had in hand. Tax
// on the distribution did leave, and stays counted.

export interface GrowthRow {
  year: number;
  /** Contributions, employer match, one-time contributions and leftover income
   * the plan invested this year, in the displayed basis. */
  added: number;
  /** Growth this year: above inflation in today's dollars, all of it in
   * nominal ones. Below zero when prices rose faster. */
  growth: number;
  /** Withdrawn this year, less what was put straight back, in the displayed
   * basis. */
  withdrawn: number;
  /** Running total of `added`, opened at the starting balance. */
  totalAdded: number;
  /** Running total of `growth`. */
  totalGrowth: number;
  /** Running total of `withdrawn`. */
  totalWithdrawn: number;
  /** End-of-year net worth, in the displayed basis. */
  netWorth: number;
}

/**
 * What the household started with: every account's balance as of the
 * simulation start. Nominal at the start month, which is also today's
 * dollars, so it needs no deflating in either basis.
 */
export function startingBalance(plan: Plan): number {
  return plan.accounts.reduce((sum, account) => sum + account.balance, 0);
}

/**
 * What this period invested out of the household's cash, nominal, split into a
 * required distribution going back and income that was never in an account.
 * The engine doesn't report it, but it is the only thing it leaves out:
 * whatever else moved a balance is on the snapshot, so it is what the recorded
 * figures don't explain of the change in net worth.
 *
 * In a year with both, the distribution is what went back first, up to all of
 * it, and only the rest is new. The household's cash is one pool, so either
 * order could be argued; this is the engine's own (`settle` in
 * `sim/period.rs`), and it never calls money new that was in an account.
 */
function reinvested(
  s: PeriodSnapshot,
  openingNetWorth: number,
): { back: number; fresh: number } {
  const recorded = moneyIn(s) + s.growth - grossWithdrawals(s);
  const unexplained = s.net_worth - openingNetWorth - recorded;
  // Under half a cent is arithmetic residue.
  if (unexplained < 0.005) return { back: 0, fresh: 0 };
  const back = Math.min(unexplained, s.required_distributions);
  const fresh = unexplained - back;
  return { back, fresh: fresh < 0.005 ? 0 : fresh };
}

const moneyIn = (s: PeriodSnapshot) =>
  s.contributions + s.employer_match + s.one_time_contributions;

const grossWithdrawals = (s: PeriodSnapshot) =>
  Object.values(s.withdrawals).reduce<number>((sum, v) => sum + (v ?? 0), 0);

export function growthRows(
  projection: Projection,
  plan: Plan,
  realDollars: boolean,
): GrowthRow[] {
  // Each year's flows are deflated by that year's own deflator and *then*
  // accumulated, so a running total is the running sum of the bars above it
  // and never falls in a year nothing went in. Deflating the nominal running
  // total instead would do both.
  let openingNetWorth = startingBalance(plan);
  let totalAdded = openingNetWorth;
  let totalGrowth = 0;
  let totalWithdrawn = 0;
  return projection.snapshots.map((s) => {
    const d = flowDivisor(s, realDollars);
    const { back, fresh } = reinvested(s, openingNetWorth);
    const added = (moneyIn(s) + fresh) / d;
    const growth = growthShown(s, realDollars);
    const withdrawn = (grossWithdrawals(s) - back) / d;
    openingNetWorth = s.net_worth;
    totalAdded += added;
    totalGrowth += growth;
    totalWithdrawn += withdrawn;
    return {
      year: s.period_start.year,
      added,
      growth,
      withdrawn,
      totalAdded,
      totalGrowth,
      totalWithdrawn,
      netWorth: s.net_worth / balanceDivisor(s, realDollars),
    };
  });
}

export interface GrowthSummary {
  /** Cumulative growth at the end of the projection, in the displayed basis. */
  totalGrowth: number;
  /** Starting balance plus everything added, at the end of the projection. */
  totalAdded: number;
  /** Dollars grown per dollar in, or null when nothing has gone in. Below
   * zero when the money in lost ground to inflation. */
  perDollar: number | null;
  /** First year the running growth total overtakes what went in, or null. */
  crossoverYear: number | null;
}

export function growthSummary(rows: GrowthRow[]): GrowthSummary {
  const last = rows[rows.length - 1];
  const crossover = rows.find((r) => r.totalGrowth > r.totalAdded);
  const totalAdded = last?.totalAdded ?? 0;
  return {
    totalGrowth: last?.totalGrowth ?? 0,
    totalAdded,
    perDollar: totalAdded > 0 ? (last?.totalGrowth ?? 0) / totalAdded : null,
    crossoverYear: crossover?.year ?? null,
  };
}
