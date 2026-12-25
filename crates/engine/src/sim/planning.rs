//! What a run works out once, before any path is simulated: the plan's
//! boundaries resolved to months, and each year's **fixed part** — every
//! figure that is the same whatever markets do (#230).
//!
//! A Monte Carlo run simulates one plan thousands of times, and only the
//! returns differ. Income, spending, contributions and their limits, the
//! employer match, one-time deposits and the inflation factors come out the
//! same on every path, so [`PlannedRun::new`] works them out once and every
//! path reads them.
//!
//! What belongs here is what follows from the plan, the yearly figures and
//! the run's price level alone. Anything that reads a balance, a return or
//! the year's tax bill differs by path and is a step in `sim::period`: the
//! required distribution, interest, dividends, tax, withdrawals, growth.
//! The planning steps are given no `RunState`, so none can read a balance by
//! mistake.
//!
//! The price level is fixed for a *run*, not for a plan. A historical replay
//! gives each start year its own prices, so each one is planned separately.

use std::collections::{BTreeMap, BTreeSet};

use crate::model::{
    Account, AccountId, AccountKind, CashFlowStream, Contribution, GrowthRule, OneTimeContribution,
    Person, PersonId, Plan, PriceLevel, StreamBoundary, StreamDirection, StreamId, StreamKind,
    TaxFigures, YearMonth,
};
use crate::strategies::PeriodIndex;

use super::period::{RunState, Warnings};
use super::{
    calendar_period, contributions, early_access, growth_factor, overlap_fraction, period_count,
    resolve_boundary, survivor, OneTimeInfo, SimWarning, StreamInfo,
};

/// A plan ready to simulate: everything its paths share.
pub(super) struct PlannedRun<'a> {
    pub plan: &'a Plan,
    /// One per simulated period, in order.
    pub periods: Vec<PlannedPeriod<'a>>,
    /// Where every path starts: opening balances, each account's
    /// early-withdrawal rules, and what resolving the plan had to report.
    pub opening: RunState,
    /// The month ordinary surplus starts being swept into the taxable
    /// account, resolved from `Assumptions::sweep_surplus_from`. `None`
    /// never sweeps.
    pub sweep_from: Option<YearMonth>,
    /// Index into `plan.accounts` (and `RunState::accounts`, built parallel
    /// to it) of the account that receives the sweep and any forced
    /// distribution remainder — resolved once from
    /// `Assumptions::reinvest_into`, falling back to the first `Taxable` or
    /// `Savings` account. `None` only when the plan has neither.
    pub reinvest_into: Option<usize>,
    /// `Projection::streams`.
    pub streams: Vec<StreamInfo>,
    /// `Projection::one_time`: every one-time contribution deposited, in the
    /// order they land.
    pub one_time: Vec<OneTimeInfo>,
}

/// One period's fixed part.
pub(super) struct PlannedPeriod<'a> {
    pub ctx: PeriodContext<'a>,
    pub flows: PlannedFlows,
    /// Contributions, employer match and one-time money, in the order they
    /// land. Kept apart rather than summed per account: adding them to a
    /// balance one at a time is what every projection has always done, and
    /// a sum rounds differently.
    pub deposits: Vec<Deposit>,
    /// What planning this period reported, for each path to report in its
    /// turn among its own warnings.
    pub warnings: Warnings,
    /// `PeriodSnapshot::deflator`.
    pub deflator: f64,
    /// `PeriodSnapshot::deflator_end`.
    pub deflator_end: f64,
}

/// Money that lands in one account whatever its balance is.
pub(super) struct Deposit {
    /// Index into `plan.accounts`.
    pub account: usize,
    pub amount: f64,
    /// Whether it also raises the account's cost basis.
    pub adds_basis: bool,
}

impl Deposit {
    /// After-tax dollars are basis: a taxable account's cost basis, without
    /// which a later withdrawal would tax them again as gain, and a Roth's
    /// contributions — what it can later pay out before 59½ free of tax and
    /// penalty.
    fn into(account: usize, kind: AccountKind, amount: f64) -> Self {
        Deposit {
            account,
            amount,
            adds_basis: matches!(kind, AccountKind::Taxable | AccountKind::Roth),
        }
    }
}

/// The period's flows that no path changes. Every field is nominal dollars
/// for that period alone.
#[derive(Debug, Default)]
pub(super) struct PlannedFlows {
    /// Gross stream income, Social Security included.
    pub income: f64,
    /// `income`, attributed to the resolved stream that accrued it (#67).
    /// Recorded here because `accrue_streams` is the only place a dollar
    /// still knows which stream it came from.
    pub income_by_stream: BTreeMap<StreamId, f64>,
    /// The Social Security part of `income`, carried separately because the
    /// federal model taxes it under the provisional-income rule rather than
    /// as plain ordinary income.
    pub ss_income: f64,
    pub expenses: f64,
    /// `expenses`, attributed per stream — the expense side of
    /// `income_by_stream`.
    pub expenses_by_stream: BTreeMap<StreamId, f64>,
    /// Gross salary per person: their income streams, grown and prorated,
    /// excluding Social Security. `PercentOfSalary` contributions resolve
    /// against the owner's own earned income.
    pub salary: BTreeMap<PersonId, f64>,
    /// Employee contributions, out of household cash.
    pub contributions: f64,
    /// `contributions`, per receiving account. Employer match is excluded
    /// here for the same reason it is excluded from `contributions`.
    pub contributions_by_account: BTreeMap<AccountId, f64>,
    /// Employer match — never passes through household cash.
    pub employer_match: f64,
    /// One-time contributions deposited this period: money from outside the
    /// plan, which like the employer match never passes through household
    /// cash.
    pub one_time_contributions: f64,
    /// The household's own pre-tax deposits this period: paycheck deferrals
    /// and HSA contributions both. The employer's pre-tax money is not here
    /// — it was never in salary, so it is neither income nor a deduction
    /// from it.
    pub pretax_contributions: f64,
    /// The part of `pretax_contributions` that went into HSAs. Deducted from
    /// the household's whole income rather than from pay alone, so
    /// `base_income` needs it on its own (#233).
    pub hsa_contributions: f64,
    /// Employer money deposited into Roth accounts this period. Also never
    /// in salary, but income to the employee in the year it is allocated
    /// (IRS Notice 2024-2, Q&A L-2), so `base_income` adds it on top.
    pub roth_employer_contributions: f64,
}

/// Where one period sits in time. Fixed before its steps run, and read-only
/// to all of them.
#[derive(Clone, Copy)]
pub(super) struct PeriodContext<'a> {
    pub period: PeriodIndex,
    pub start: YearMonth,
    /// Exclusive: the next period's start.
    pub end: YearMonth,
    /// Calendar year the period starts in — what statutory limits are
    /// indexed and catch-up tiers are tested against.
    pub year: i32,
    /// Years from the simulation start to this period's start; the exponent
    /// every compounding assumption is raised to.
    pub years_elapsed: f64,
    /// Share of a year this period covers. 1.0 for every period but a
    /// stub period 0 — a plan that starts in September opens with 4/12 —
    /// and what every annual figure the period touches is scaled by.
    pub fraction: f64,
    /// The run's price level: what every inflation-driven figure grows by.
    pub prices: &'a PriceLevel,
}

impl<'a> PeriodContext<'a> {
    /// Pure calendar arithmetic: period *n* is calendar year
    /// `start.year + n`, truncated at the front for *n* = 0. A plan that
    /// starts in September gets a four-month stub and then whole years,
    /// rather than a uniform Sep–Sep grid straddling two tax years each
    /// (#106). `PeriodContext::fraction` is what every annual figure —
    /// growth, contribution caps, the RMD — is scaled by, so the stub
    /// does not get a full year of anything.
    fn new(start: YearMonth, period: PeriodIndex, prices: &'a PriceLevel) -> Self {
        let (period_start, period_end) = calendar_period(start, period);
        PeriodContext {
            period,
            start: period_start,
            end: period_end,
            year: period_start.year,
            years_elapsed: start.months_until(period_start) as f64 / 12.0,
            fraction: period_start.months_until(period_end) as f64 / 12.0,
            prices,
        }
    }

    /// Fraction of this period that overlaps `[start, end)`.
    pub(super) fn overlap(&self, start: YearMonth, end: YearMonth) -> f64 {
        overlap_fraction(self.start, self.end, start, end)
    }

    /// Cumulative inflation factor at period start: divide any nominal flow
    /// by it to get simulation-start dollars.
    fn deflator(&self) -> f64 {
        self.prices.growth(0.0, self.years_elapsed)
    }

    /// Cumulative inflation factor at period end — the next period's
    /// `deflator`, since periods tile the timeline. What a balance, which is
    /// an end-of-period figure, is divided by.
    fn deflator_end(&self) -> f64 {
        self.prices.growth(0.0, self.years_elapsed + self.fraction)
    }
}

/// Where a resolved stream came from. Plan streams are what the user typed;
/// the other two are synthesized by `survivor` and are taxed (Social
/// Security) or scaled (a survivor continuation) differently.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum StreamSource {
    Plan,
    SocialSecurity,
    SurvivorContinuation,
}

/// A plan stream with its boundaries resolved to concrete months, ready for
/// the period loop to prorate.
struct ResolvedStream<'a> {
    stream: &'a CashFlowStream,
    start: YearMonth,
    /// Exclusive.
    end: YearMonth,
    source: StreamSource,
    /// The month `growth` compounds from: the simulation start, except for
    /// a pension, whose amount is quoted at its first payment
    /// (`StreamKind::Pension`).
    growth_from: YearMonth,
}

/// A contribution entry with its boundaries resolved to concrete months,
/// ready for the period loop to prorate — the contribution analogue of
/// `ResolvedStream`.
pub(super) struct ResolvedContribution<'a> {
    /// Index into `plan.accounts`.
    pub account: usize,
    pub entry: &'a Contribution,
    pub start: YearMonth,
    /// Exclusive.
    pub end: YearMonth,
}

/// A one-time contribution with its date resolved to the month it lands in,
/// already known to fall inside the horizon — ready for the period loop to
/// deposit exactly once.
struct ResolvedOneTime<'a> {
    /// Index into `plan.accounts`.
    account: usize,
    entry: &'a OneTimeContribution,
    month: YearMonth,
}

/// What the planning steps read: the plan with its boundaries resolved.
struct PlanInputs<'a> {
    plan: &'a Plan,
    /// The yearly tax figures the run is under — what the contribution
    /// step clamps to. The tax model was built from the same figures.
    figures: &'a TaxFigures,
    /// Plan, Social Security and survivor-continuation streams, boundaries
    /// already resolved to concrete months.
    streams: &'a [ResolvedStream<'a>],
    /// Every account's contribution entries, boundaries already resolved to
    /// concrete months, in plan account order. An entry whose boundary
    /// could not be resolved is absent — it was reported instead.
    contributions: &'a [ResolvedContribution<'a>],
    /// Every one-time contribution that lands inside the horizon, resolved
    /// to its month, in plan account order.
    one_time: &'a [ResolvedOneTime<'a>],
    /// The month household spending steps down, and by what factor. `None`
    /// whenever it would be a no-op.
    survivor_step_down: Option<(YearMonth, f64)>,
    /// The month Social Security starts paying only part of its scheduled
    /// benefit, and what part — `Assumptions::social_security_reduction`.
    /// `None` whenever it would be a no-op.
    ss_reduction: Option<(YearMonth, f64)>,
}

impl<'a> PlannedRun<'a> {
    /// Resolves `plan` against `prices` and works out every period's fixed
    /// part. Once per run: a path then starts from `opening` and walks
    /// `periods`.
    pub(super) fn new(plan: &'a Plan, figures: &TaxFigures, prices: &'a PriceLevel) -> Self {
        let start = plan.sim_config.start;
        let end = plan.end_month();
        let mut opening = RunState::new(plan);
        let warnings = &mut opening.warnings;

        // Materialize Social Security benefits — including the survivor step-up
        // at the first death — and the reduced continuations of any stream with
        // a survivor percentage. Declared before `streams`, which borrows them.
        let mut ss_warnings = Vec::new();
        let ss_streams = survivor::social_security_streams(plan, &mut ss_warnings);
        for warning in ss_warnings {
            warnings.push(warning);
        }
        let continuations = survivor::stream_continuations(plan);
        let streams = resolve_streams(plan, &ss_streams, &continuations, warnings);
        let contributions = resolve_contributions(plan, warnings);
        let one_time = resolve_one_time(plan, warnings);

        // When ordinary surplus starts being swept into the taxable account.
        // `None` means never — which is also what an unresolvable boundary
        // (a person deleted after it was chosen) falls back to, loudly: the
        // alternative is silently sweeping decades of working-phase cash the
        // household has already spent.
        let sweep_from = match &plan.assumptions.sweep_surplus_from {
            None => None,
            Some(boundary) => {
                let resolved = resolve_boundary(plan, boundary, start, end);
                if resolved.is_none() {
                    warnings.push(SimWarning::SweepBoundaryUnresolved);
                }
                resolved
            }
        };

        // Household spending steps down at the first death. Resolved once here,
        // and `None` whenever it would be a no-op — no survivor transition, or
        // a factor of 1.0 — so plans without one are arithmetically untouched.
        let survivor_step_down = plan
            .first_death()
            .map(|(month, _)| (month, plan.assumptions.survivor_expense_factor))
            .filter(|(_, factor)| *factor != 1.0);

        // Social Security's assumed cut, resolved the same way: `None` when
        // absent or a no-op, so plans without one are arithmetically untouched.
        let ss_reduction = plan
            .assumptions
            .social_security_reduction
            .map(|r| (r.from, r.payable_fraction))
            .filter(|(_, payable)| *payable != 1.0);

        // Early-withdrawal rules are fixed by birth and retirement dates, so
        // they resolve once; each period only turns them into shares.
        for (account, access) in opening
            .accounts
            .iter_mut()
            .zip(early_access::resolve(plan, &mut opening.warnings))
        {
            account.early = access;
        }

        let inputs = PlanInputs {
            plan,
            figures,
            streams: &streams,
            contributions: &contributions,
            one_time: &one_time,
            survivor_step_down,
            ss_reduction,
        };

        // Accounts whose contribution has already been reported as clamped,
        // so each is reported once across the run. See `contributions`.
        let mut clamps_reported = BTreeSet::new();
        let mut deposited = Vec::new();
        let periods = (0..period_count(start, end))
            .map(|period| {
                let ctx = PeriodContext::new(start, period, prices);
                plan_period(&inputs, ctx, &mut clamps_reported, &mut deposited)
            })
            .collect();

        PlannedRun {
            plan,
            periods,
            opening,
            sweep_from,
            reinvest_into: reinvest_target(plan),
            streams: streams
                .iter()
                .map(|r| StreamInfo {
                    id: r.stream.id.clone(),
                    name: r.stream.name.clone(),
                    direction: r.stream.direction,
                })
                .collect(),
            one_time: deposited,
        }
    }
}

/// Runs the planning steps of one period — the first three of the pipeline
/// `simulate` documents.
fn plan_period<'a>(
    inputs: &PlanInputs,
    ctx: PeriodContext<'a>,
    clamps_reported: &mut BTreeSet<AccountId>,
    deposited: &mut Vec<OneTimeInfo>,
) -> PlannedPeriod<'a> {
    let mut planned = PlannedPeriod {
        deflator: ctx.deflator(),
        deflator_end: ctx.deflator_end(),
        ctx,
        flows: PlannedFlows::default(),
        deposits: Vec::new(),
        warnings: Warnings::default(),
    };
    accrue_streams(inputs, &ctx, &mut planned.flows);
    contribute(inputs, &ctx, &mut planned, clamps_reported);
    deposit_one_time(inputs, &ctx, &mut planned, deposited);
    planned
}

/// The plan's streams, Social Security and the survivor continuations, with
/// their boundaries resolved.
fn resolve_streams<'a>(
    plan: &'a Plan,
    social_security: &'a [CashFlowStream],
    continuations: &'a [(CashFlowStream, &'a CashFlowStream)],
    warnings: &mut Warnings,
) -> Vec<ResolvedStream<'a>> {
    let (start, end) = (plan.sim_config.start, plan.end_month());
    // Resolve stream boundaries to concrete months once, keeping track of
    // where each stream came from: Social Security income is tallied
    // separately in step 1 because the federal tax model applies the
    // partial-taxability rule to it rather than taxing it as plain ordinary
    // income, and a survivor continuation is exempt from the household
    // expense step-down below (its percentage is the step-down).
    let mut resolved_streams: Vec<ResolvedStream> = Vec::new();
    // Each stream also names the stream its growth is anchored by: itself,
    // or for a survivor continuation the plan stream it continues.
    let tagged_streams = plan
        .streams
        .iter()
        .map(|s| (s, StreamSource::Plan, s))
        .chain(
            social_security
                .iter()
                .map(|s| (s, StreamSource::SocialSecurity, s)),
        )
        .chain(
            continuations
                .iter()
                .map(|(s, base)| (s, StreamSource::SurvivorContinuation, *base)),
        );
    for (stream, source, anchor) in tagged_streams {
        match (
            resolve_boundary(plan, &stream.start, start, end),
            resolve_boundary(plan, &stream.end, start, end),
        ) {
            (Some(s), Some(e)) => {
                // A survivor percentage overrides the stream's own end for
                // the owner's full-amount portion: it stops at their death
                // even if `end` runs past it, and `stream_continuations`
                // picks it up from there at the reduced rate.
                let e = match survivor::full_amount_ends_at(plan, stream) {
                    Some(death) => e.min(death),
                    None => e,
                };
                let e = match pay_until_retirement(plan, stream) {
                    Some(person) => e.min(person.work_end()),
                    None => e,
                };
                resolved_streams.push(ResolvedStream {
                    stream,
                    start: s,
                    end: e,
                    source,
                    growth_from: growth_anchor(plan, anchor, start, end),
                })
            }
            _ => warnings.push(SimWarning::UnknownPersonRef {
                stream: stream.id.clone(),
            }),
        }
    }
    resolved_streams
}

/// The person whose pay this is, if it runs until their own retirement: a
/// death before then ends it too (#234). Only the owner's own income —
/// spending, and anyone else's pay, tied to the same retirement keep its
/// date, and an end the user typed is left alone.
fn pay_until_retirement<'a>(plan: &'a Plan, stream: &CashFlowStream) -> Option<&'a Person> {
    match (stream.direction, &stream.owner, &stream.end) {
        (StreamDirection::Income, Some(owner), StreamBoundary::AtRetirement(retiring))
            if owner == retiring =>
        {
            plan.person(owner)
        }
        _ => None,
    }
}

/// Every account's contribution entries, with their windows resolved.
fn resolve_contributions<'a>(
    plan: &'a Plan,
    warnings: &mut Warnings,
) -> Vec<ResolvedContribution<'a>> {
    let (start, end) = (plan.sim_config.start, plan.end_month());
    // Contribution entries resolve the same way streams do, once, up front.
    // An entry pinned to a person who has since been deleted has no window
    // to resolve; it contributes nothing and says so, once per account.
    let mut resolved_contributions: Vec<ResolvedContribution> = Vec::new();
    for (idx, account) in plan.accounts.iter().enumerate() {
        // Nothing more is saved into the accounts of someone who dies before
        // retiring, however long the entry was to run (#234). A death after
        // retirement leaves every window as written.
        let death = plan
            .person(&account.owner)
            .filter(|owner| owner.dies_before_retiring())
            .map(Person::death_month);
        for entry in &account.contributions {
            match (
                resolve_boundary(plan, &entry.start, start, end),
                resolve_boundary(plan, &entry.end, start, end),
            ) {
                (Some(s), Some(e)) => resolved_contributions.push(ResolvedContribution {
                    account: idx,
                    entry,
                    start: s,
                    end: death.map_or(e, |death| e.min(death)),
                }),
                _ => warnings.push(SimWarning::ContributionBoundaryUnresolved {
                    account: account.id.clone(),
                }),
            }
        }
    }
    resolved_contributions
}

/// Every one-time contribution that lands inside the horizon.
fn resolve_one_time<'a>(plan: &'a Plan, warnings: &mut Warnings) -> Vec<ResolvedOneTime<'a>> {
    let (start, end) = (plan.sim_config.start, plan.end_month());
    // One-time contributions resolve the same way, to the one month each
    // lands in. A month outside `[start, end)` is simply never deposited, and
    // neither case is a mistake worth a warning: before the start is where a
    // lump sum the refreshed balances already hold ends up, and the horizon
    // is exclusive. An entry tied to a deleted person has no month at all,
    // and says so exactly as a recurring entry does.
    let mut resolved_one_time: Vec<ResolvedOneTime> = Vec::new();
    for (idx, account) in plan.accounts.iter().enumerate() {
        for entry in &account.one_time_contributions {
            match resolve_boundary(plan, &entry.date, start, end) {
                Some(month) if start <= month && month < end => {
                    resolved_one_time.push(ResolvedOneTime {
                        account: idx,
                        entry,
                        month,
                    })
                }
                Some(_) => {}
                None => warnings.push(SimWarning::ContributionBoundaryUnresolved {
                    account: account.id.clone(),
                }),
            }
        }
    }
    resolved_one_time
}

/// Which account receives the sweep and any forced-distribution remainder.
/// `Assumptions::reinvest_into` names one directly; `Plan::validate` rejects
/// it unless it names a `Taxable` or `Savings` account — both carry after-tax
/// cost-basis semantics, so either is a valid destination — meaning a
/// validated plan always resolves here when it names one at all. A plan that
/// skips validation (a test fixture, a stale `reinvest_into`) falls back to
/// the first such account in plan order rather than dropping the money.
fn reinvest_target(plan: &Plan) -> Option<usize> {
    let is_reinvest_target =
        |a: &Account| matches!(a.kind, AccountKind::Taxable | AccountKind::Savings);
    plan.assumptions
        .reinvest_into
        .as_ref()
        .and_then(|id| {
            plan.accounts
                .iter()
                .position(|a| &a.id == id && is_reinvest_target(a))
        })
        .or_else(|| plan.accounts.iter().position(is_reinvest_target))
}

/// The month a stream's `growth` compounds from. A pension's amount is its
/// first payment, so its COLA starts there — or at the simulation start for
/// a pension already in payment. Every other stream is in simulation-start
/// dollars. An unresolvable start (a deleted person) falls back to the
/// simulation start; the stream itself already warns.
fn growth_anchor(
    plan: &Plan,
    stream: &CashFlowStream,
    start: YearMonth,
    end: YearMonth,
) -> YearMonth {
    match stream.kind {
        StreamKind::General => start,
        StreamKind::Pension => resolve_boundary(plan, &stream.start, start, end)
            .map_or(start, |first_payment| first_payment.max(start)),
    }
}

/// Step 1 — accrue stream income and expenses, prorated by months active.
fn accrue_streams(run: &PlanInputs, ctx: &PeriodContext, flows: &mut PlannedFlows) {
    for resolved in run.streams {
        let stream = resolved.stream;
        let fraction = ctx.overlap(resolved.start, resolved.end);
        if fraction <= 0.0 {
            continue;
        }
        // Household spending — the expense streams no one owns — drops to
        // the survivor factor from the first death. The period's active
        // window is split at that month rather than the whole period being
        // scaled one way or the other, so the transition period is exact
        // rather than all-or-nothing.
        let active = match run.survivor_step_down {
            Some((death, factor))
                if stream.direction == StreamDirection::Expense
                    && stream.owner.is_none()
                    && resolved.source != StreamSource::SurvivorContinuation =>
            {
                ctx.overlap(resolved.start, resolved.end.min(death))
                    + factor * ctx.overlap(resolved.start.max(death), resolved.end)
            }
            // A Social Security cut splits the window the same way. Survivor
            // benefits are Social Security streams too, so they are cut
            // alike; `ss_income` below sums this amount, so the taxable
            // share of benefits falls with it.
            _ => match run.ss_reduction {
                Some((cut, payable)) if resolved.source == StreamSource::SocialSecurity => {
                    ctx.overlap(resolved.start, resolved.end.min(cut))
                        + payable * ctx.overlap(resolved.start.max(cut), resolved.end)
                }
                _ => fraction,
            },
        };
        // Counted from the stream's own anchor rather than
        // `ctx.years_elapsed`: the two agree for every stream but a pension,
        // whose COLA only starts at its first payment. Not yet paying is
        // no growth, not negative growth.
        let from = run.plan.sim_config.start.months_until(resolved.growth_from) as f64 / 12.0;
        let years = resolved.growth_from.months_until(ctx.start).max(0) as f64 / 12.0;
        let growth = match (resolved.source, stream.growth) {
            // A cost-of-living adjustment follows the run's prices, which in
            // a replay are not the plan's own. Any other fixed rate, a
            // pension's included, is the rate its owner typed.
            (StreamSource::SocialSecurity, GrowthRule::Fixed(cola)) => {
                ctx.prices.cola_growth(cola, from, years)
            }
            (_, rule) => growth_factor(rule, ctx.prices, from, years),
        };
        let amount = stream.annual_amount * growth * active * ctx.fraction;
        match stream.direction {
            StreamDirection::Income => {
                flows.income += amount;
                *flows
                    .income_by_stream
                    .entry(stream.id.clone())
                    .or_insert(0.0) += amount;
                if resolved.source == StreamSource::SocialSecurity {
                    flows.ss_income += amount;
                } else if let Some(owner) = &stream.owner {
                    // What percentage contributions and the match are a
                    // share of. Pay with a typed end date runs on past an
                    // early death, but nothing is saved out of those months
                    // (#234).
                    let earned = match run.plan.person(owner) {
                        Some(person) if person.dies_before_retiring() => {
                            stream.annual_amount
                                * growth
                                * ctx
                                    .overlap(resolved.start, resolved.end.min(person.death_month()))
                                * ctx.fraction
                        }
                        _ => amount,
                    };
                    *flows.salary.entry(owner.clone()).or_insert(0.0) += earned;
                }
            }
            StreamDirection::Expense => {
                flows.expenses += amount;
                *flows
                    .expenses_by_stream
                    .entry(stream.id.clone())
                    .or_insert(0.0) += amount;
            }
        }
    }
}

/// Step 2 — contribute to accounts: resolve each account's dated entries
/// for the months they are active this period, clamp the account to the
/// owner's shared statutory limits for that year, then add the employer
/// match those deferrals earn. See `contributions`.
fn contribute(
    run: &PlanInputs,
    ctx: &PeriodContext,
    planned: &mut PlannedPeriod,
    reported: &mut BTreeSet<AccountId>,
) {
    let PlannedPeriod {
        flows,
        deposits,
        warnings,
        ..
    } = planned;
    let plan = run.plan;
    // Modes and statutory limits both depend on the year, so the split is
    // resolved per period rather than once. The working share is no longer
    // a gate on the owner's own contributions — each entry's `end` is —
    // but it is still the denominator a percent-of-salary entry is scaled
    // by, and what the employer match and the 415(c) cap are bound to.
    let working: BTreeMap<PersonId, f64> = plan
        .people
        .iter()
        .map(|p| {
            (
                p.id.clone(),
                ctx.overlap(plan.sim_config.start, p.work_end()),
            )
        })
        .collect();
    let inputs = contributions::Inputs {
        ctx,
        figures: run.figures,
        contributions: run.contributions,
        salary: &flows.salary,
        working: &working,
    };
    let allowed = contributions::allowed_contributions(plan, &inputs, reported, warnings);
    // The match is gated on what the employee actually deferred, so it is
    // resolved from the post-clamp figures rather than alongside them.
    let matched = contributions::employer_match(plan, &inputs, &allowed, reported, warnings);

    for (idx, account) in plan.accounts.iter().enumerate() {
        // Employer dollars land in whichever account the destination routed
        // them to, so they are deposited alongside the employee's — and
        // that account's kind decides how they are taxed going in: pre-tax
        // not at all, Roth as income.
        let amount = allowed[idx] + matched[idx];
        if amount <= 0.0 {
            continue;
        }
        // Roth employer money counts as basis too: it is taxed to the
        // employee going in, so it is not earnings coming out.
        deposits.push(Deposit::into(idx, account.kind, amount));
        if matches!(
            account.kind,
            AccountKind::TraditionalPreTax | AccountKind::Hsa
        ) {
            flows.pretax_contributions += allowed[idx];
        }
        // `matched[idx]` is always 0 here: the app has no employer money
        // into an HSA. If it gains some, it belongs in neither figure, as
        // with any pre-tax employer money — Pub 969 leaves it out of income
        // and gives no deduction for it.
        if account.kind == AccountKind::Hsa {
            flows.hsa_contributions += allowed[idx];
        }
        if account.kind == AccountKind::Roth {
            flows.roth_employer_contributions += matched[idx];
        }
        flows.contributions += allowed[idx];
        if allowed[idx] > 0.0 {
            flows
                .contributions_by_account
                .insert(account.id.clone(), allowed[idx]);
        }
        flows.employer_match += matched[idx];
    }
}

/// Step 3 — deposit one-time contributions: lump sums from outside the plan,
/// such as a home sale's proceeds, each in the period its month falls in.
///
/// Nothing here touches household cash. The money did not come out of this
/// period's income, so it is not in `contributions`, it is not taxed, and it
/// never enters `settle`'s arithmetic — which is the whole difference from a
/// one-month recurring entry, whose dollars `settle` would find by selling
/// investments. It raises one balance, and the cost basis of a `Taxable`
/// one: these are after-tax dollars, and without basis a later withdrawal
/// would tax them again as gain.
///
/// Runs before `distribute`, the accrual steps and `settle`, as `contribute`
/// does, so the money is part of the portfolio for the rest of the period: a
/// shortfall that year can draw on it, a `Savings` destination earns the
/// period's interest on it, and `grow` gives it the period's whole return
/// whatever month it arrived in — the whole-period convention every flow
/// follows.
///
/// The amount grows from plan start to the start of *this period* rather
/// than to its exact month: the exponent a stream and the deflator use, so
/// an inflation-grown entry reads back as exactly the figure typed in
/// today's dollars.
fn deposit_one_time(
    run: &PlanInputs,
    ctx: &PeriodContext,
    planned: &mut PlannedPeriod,
    one_time: &mut Vec<OneTimeInfo>,
) {
    for resolved in run.one_time {
        if resolved.month < ctx.start || resolved.month >= ctx.end {
            continue;
        }
        let entry = resolved.entry;
        let amount =
            entry.amount.max(0.0) * growth_factor(entry.growth, ctx.prices, 0.0, ctx.years_elapsed);
        if amount <= 0.0 {
            continue;
        }
        let account = &run.plan.accounts[resolved.account];
        planned
            .deposits
            .push(Deposit::into(resolved.account, account.kind, amount));
        planned.flows.one_time_contributions += amount;
        one_time.push(OneTimeInfo {
            account: account.id.clone(),
            id: entry.id.clone(),
            name: entry.name.clone(),
            period: ctx.period,
            amount,
        });
    }
}
