mod contributions;
mod early_access;
mod historical;
mod monte_carlo;
mod period;
mod planning;
mod projection;
mod required_distributions;
mod survivor;

pub use historical::{
    backtest, backtest_cohort, history, BacktestResult, CohortDetail, CohortRunner, CohortStatus,
    CohortSummary, HistoricalYear, MarketYear,
};
pub use monte_carlo::{
    run_monte_carlo, run_monte_carlo_with, Cancelled, MonteCarloConfig, MonteCarloDiagnostics,
    MonteCarloResult, PathGroupStats, PeriodPercentiles, RunControl, Spread,
    EARLY_RETIREMENT_WINDOW_YEARS,
};
pub use projection::{
    MagiOverrun, OneTimeInfo, PeriodSnapshot, Projection, Rule55Ineligibility, SimWarning,
    StreamInfo,
};

use crate::model::{GrowthRule, Plan, PriceLevel, StreamBoundary, TaxFigures, YearMonth};
use crate::strategies::{DrawdownStrategy, ReturnModel, TaxModel};

use period::{FinishedPeriod, RunContext};
use planning::PlannedRun;

/// Runs one deterministic-or-stochastic simulation path over the plan.
///
/// Pure function: no global state, `plan` is untouched, and all randomness
/// (V2) is derived from `path_id` — so Monte Carlo is N independent paths.
///
/// A run is two halves. `PlannedRun::new` works out what no return can
/// change — steps 1 to 3 below, for every period — and `run_path` takes one
/// path through the rest. Monte Carlo plans once and runs many paths over it.
///
/// Per-period order (documented so results are explainable):
/// 1. accrue stream income and expenses (prorated by months active)
/// 2. contribute to accounts: resolve each account's dated contribution
///    entries for the months they are active, clamp the account to the
///    owner's shared statutory limits for that year, then add the employer
///    match those deferrals earn — see `contributions`
/// 3. deposit any one-time contribution landing this period: money from
///    outside the plan, which raises a balance without touching household
///    cash, income or tax
/// 4. force out each pre-tax account owner's required minimum distribution,
///    once they are past their RMD age — see `required_distributions`
/// 5. mark how much of each account's withdrawals this period would come
///    before its owner may take them freely — see `early_access`
/// 6. tax ordinary income (gross income minus pre-tax deferrals, plus any
///    required distribution), in a single pass over the whole period
/// 7. reinvest the leftover in the taxable account — always for the forced
///    distribution, and for ordinary surplus once the sweep boundary has
///    been reached — or draw down the shortfall (grossed up through the tax
///    model)
/// 8. apply market growth to post-flow balances
/// 9. hand the finished period to the run's `Recorder`, which here takes a
///    snapshot of it
///
/// Prices rise at the plan's own `Assumptions::inflation`; see
/// `simulate_with_prices` for a run against any other price level.
pub fn simulate(
    plan: &Plan,
    figures: &TaxFigures,
    returns: &dyn ReturnModel,
    tax: &dyn TaxModel,
    drawdown: &dyn DrawdownStrategy,
    path_id: u64,
) -> Projection {
    let prices = PriceLevel::Constant(plan.assumptions.inflation);
    simulate_with_prices(plan, figures, &prices, returns, tax, drawdown, path_id)
}

/// `simulate` against `prices` rather than the plan's own inflation — a
/// historical replay, where each year brings its own. Everything
/// inflation-driven inside the loop reads `prices`: the deflators, every
/// inflation-grown stream, contribution and one-time amount. The tax model
/// and drawdown are built by the caller, so they must be given the same
/// price level (`lib::tax_model`, `lib::drawdown`).
pub fn simulate_with_prices(
    plan: &Plan,
    figures: &TaxFigures,
    prices: &PriceLevel,
    returns: &dyn ReturnModel,
    tax: &dyn TaxModel,
    drawdown: &dyn DrawdownStrategy,
    path_id: u64,
) -> Projection {
    let planned = PlannedRun::new(plan, figures, prices);
    let run = RunContext {
        planned: &planned,
        returns,
        tax,
        drawdown,
        path_id,
    };
    let mut recorder = SnapshotRecorder {
        drawdown,
        snapshots: Vec::with_capacity(planned.periods.len()),
    };
    let warnings = run_path(&run, &mut recorder);
    Projection {
        snapshots: recorder.snapshots,
        warnings,
        streams: planned.streams,
        one_time: planned.one_time,
    }
}

/// Takes one path through a planned run, handing each period to `recorder`
/// as it finishes. The one simulation loop: a projection, a Monte Carlo path
/// and a historical cohort differ in their strategies and in what their
/// recorder keeps, never in what happens here.
///
/// Returns everything the run had to report, the planning included.
fn run_path(run: &RunContext, recorder: &mut impl Recorder) -> Vec<SimWarning> {
    let mut state = run.planned.opening.clone();
    for planned in &run.planned.periods {
        let period = period::run(run, planned, &mut state);
        recorder.record(FinishedPeriod {
            planned,
            period,
            accounts: &state.accounts,
        });
    }
    state.warnings.into_vec()
}

/// What a path does with each period it finishes. A recorder only reads: it
/// keeps what its caller needs and has no way to change the simulation.
trait Recorder {
    fn record(&mut self, finished: FinishedPeriod);
}

/// Keeps every period in full — what a `Projection` is made of.
struct SnapshotRecorder<'a> {
    /// Names the phase in force each period.
    drawdown: &'a dyn DrawdownStrategy,
    snapshots: Vec<PeriodSnapshot>,
}

impl Recorder for SnapshotRecorder<'_> {
    fn record(&mut self, finished: FinishedPeriod) {
        let phase = self.drawdown.phase(finished.planned.ctx.period);
        self.snapshots
            .push(finished.snapshot(phase.map(str::to_owned)));
    }
}

/// How many periods the horizon `[start, end)` covers: one per calendar
/// year it touches.
///
/// `end` is `Plan::end_month`, the last survivor's death month, and is
/// exclusive — so a plan ending in January of a year does not open a period
/// for that year. The last period is then the calendar year the final
/// simulated month falls in, running to its December, which is the
/// documented final-period convention.
fn period_count(start: YearMonth, end: YearMonth) -> usize {
    if end <= start {
        return 0;
    }
    (end.add_months(-1).year - start.year + 1) as usize
}

/// The `[start, end)` months of period `n` on the calendar-year grid: the
/// plan start through the following January for period 0, and whole calendar
/// years after that.
pub(crate) fn calendar_period(start: YearMonth, period: usize) -> (YearMonth, YearMonth) {
    let january = |year: i32| YearMonth::new(year, 1);
    let first = if period == 0 {
        start
    } else {
        january(start.year + period as i32)
    };
    (first, january(start.year + period as i32 + 1))
}

pub(crate) fn resolve_boundary(
    plan: &Plan,
    boundary: &StreamBoundary,
    start: YearMonth,
    end: YearMonth,
) -> Option<YearMonth> {
    match boundary {
        StreamBoundary::PlanStart => Some(start),
        StreamBoundary::PlanEnd => Some(end),
        StreamBoundary::Date(d) => Some(*d),
        StreamBoundary::AtRetirement(person) => Some(plan.person(person)?.retirement),
        StreamBoundary::AtDeath(person) => {
            let p = plan.person(person)?;
            Some(p.month_at_age(p.life_expectancy_age))
        }
        StreamBoundary::AtAge(person, age) => Some(plan.person(person)?.month_at_age(*age)),
    }
}

/// Fraction of the period [period_start, period_end) that overlaps the
/// active window [window_start, window_end).
fn overlap_fraction(
    period_start: YearMonth,
    period_end: YearMonth,
    window_start: YearMonth,
    window_end: YearMonth,
) -> f64 {
    let period_len = period_start.months_until(period_end);
    if period_len <= 0 {
        return 0.0;
    }
    let overlap_start = period_start.max(window_start);
    let overlap_end = period_end.min(window_end);
    let overlap = overlap_start.months_until(overlap_end).max(0);
    overlap as f64 / period_len as f64
}

/// A period's return, compounded to the share of a year the period actually
/// covers — so a four-month stub earns four months of growth rather than a
/// full year of it.
///
/// A whole period is returned untouched rather than raised to the power 1.0:
/// the calendar-year grid is then bit-for-bit what it was before stub
/// periods existed, which is what keeps the golden file still.
///
/// A rate at or below −100% — reachable only as a wild Monte Carlo draw —
/// would leave a non-positive base, whose fractional power is `NaN`.
/// Clamping reads it as a total loss, the only sane reading of it and a
/// better one than the negative balance a whole period would produce.
fn compound(rate: f64, fraction: f64) -> f64 {
    if fraction == 1.0 {
        return rate;
    }
    (1.0 + rate).max(0.0).powf(fraction) - 1.0
}

fn growth_factor(rule: GrowthRule, prices: &PriceLevel, from: f64, years: f64) -> f64 {
    match rule {
        GrowthRule::Inflation => prices.growth(from, years),
        GrowthRule::Fixed(rate) => (1.0 + rate).powf(years),
        GrowthRule::None => 1.0,
    }
}
