//! One simulated period: what it knows about itself (`PeriodContext`), what
//! it accumulates (`PeriodState`), and the steps that fill it in.
//!
//! `simulate` used to carry all of this as ~10 mutable locals in a single
//! loop body. The cost was not only length: with no shared picture of the
//! period, the two places that reach for the tax model — the bill on stream
//! income and the withdrawal gross-up — could not see each other, and
//! drifted into taxing the same period twice (#54). `PeriodState` is that
//! shared picture.
//!
//! Each step is a function over the period's state, so a new behavior that
//! is a *step* rather than a strategy has somewhere to go other than a new
//! statement in `simulate`.
//!
//! The three contexts, by lifetime:
//!
//! - `RunContext` — fixed for the whole run: the plan, the resolved streams,
//!   and the strategies.
//! - `RunState` — carried from period to period: balances, the dedup sets
//!   behind the warnings, and the warnings themselves.
//! - `PeriodContext` / `PeriodState` — one period's coordinates and its
//!   accumulated dollars, both rebuilt every iteration.

use std::collections::{BTreeMap, BTreeSet};

use crate::model::{
    AccountId, AccountKind, GrowthRule, PersonId, Plan, PlanType, PriceLevel, StreamDirection,
    StreamId, TaxFigures, YearMonth,
};
use crate::strategies::{
    AccountState, DrawdownStrategy, IncomeBreakdown, PeriodIndex, ReturnModel, TaxModel,
};

use super::{
    compound, contributions, growth_factor, overlap_fraction, required_distributions, MagiOverrun,
    OneTimeInfo, PeriodSnapshot, ResolvedContribution, ResolvedOneTime, ResolvedStream, SimWarning,
    StreamSource,
};

/// The warnings collected over a run, deduplicated on push.
///
/// A plain `Vec` plus a closure worked while every push happened inside the
/// loop body; a closure cannot cross a function boundary, and open-coding
/// the `contains` check in each extracted step is how the check gets
/// forgotten in the next one.
#[derive(Debug, Default)]
pub(super) struct Warnings(Vec<SimWarning>);

impl Warnings {
    pub(super) fn push(&mut self, warning: SimWarning) {
        if !self.0.contains(&warning) {
            self.0.push(warning);
        }
    }

    pub(super) fn into_vec(self) -> Vec<SimWarning> {
        self.0
    }
}

/// Everything fixed for the whole run. Read-only to every step.
pub(super) struct RunContext<'a> {
    pub plan: &'a Plan,
    /// The yearly tax figures the run is under — what the contribution
    /// step clamps to. The tax model was built from the same figures.
    pub figures: &'a TaxFigures,
    /// Plan, Social Security and survivor-continuation streams, boundaries
    /// already resolved to concrete months.
    pub streams: &'a [ResolvedStream<'a>],
    /// Every account's contribution entries, boundaries already resolved to
    /// concrete months, in plan account order. An entry whose boundary
    /// could not be resolved is absent — it was reported instead.
    pub contributions: &'a [ResolvedContribution<'a>],
    /// Every one-time contribution that lands inside the horizon, resolved
    /// to its month, in plan account order.
    pub one_time: &'a [ResolvedOneTime<'a>],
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
    /// The month household spending steps down, and by what factor. `None`
    /// whenever it would be a no-op.
    pub survivor_step_down: Option<(YearMonth, f64)>,
    /// The month Social Security starts paying only part of its scheduled
    /// benefit, and what part — `Assumptions::social_security_reduction`.
    /// `None` whenever it would be a no-op.
    pub ss_reduction: Option<(YearMonth, f64)>,
    pub returns: &'a dyn ReturnModel,
    pub tax: &'a dyn TaxModel,
    pub drawdown: &'a dyn DrawdownStrategy,
    pub path_id: u64,
}

/// What one period hands to the next.
pub(super) struct RunState {
    pub accounts: Vec<AccountState>,
    /// Accounts whose contribution has already been reported as clamped, so
    /// each is reported once across the run. See `contributions`.
    pub clamps_reported: BTreeSet<AccountId>,
    /// Whether the portfolio has already run dry — only the first period it
    /// happens in is reported.
    pub depleted: bool,
    /// Whether a forced distribution has already been reported as having
    /// nowhere to land. Same once-per-run shape as `depleted`.
    pub distribution_unallocated_reported: bool,
    /// Whether an early-withdrawal penalty has already been reported. Same
    /// once-per-run shape as `depleted`.
    pub penalty_reported: bool,
    /// Accounts whose drawdown floor has already been reported as released.
    pub floors_reported: BTreeSet<AccountId>,
    /// MAGI-target phases already reported as having gone over, by reason.
    pub magi_targets_reported: BTreeSet<(String, MagiOverrun)>,
    /// Closing balances of the previous period, indexed parallel to
    /// `plan.accounts`. `None` in the first period, which is why no required
    /// distribution is taken there — see `required_distributions`.
    pub prior_balances: Option<Vec<f64>>,
    pub warnings: Warnings,
    /// Every one-time contribution deposited so far, in the order they
    /// landed — `Projection::one_time`.
    pub one_time: Vec<OneTimeInfo>,
}

impl RunState {
    pub(super) fn new(plan: &Plan) -> Self {
        RunState {
            accounts: plan
                .accounts
                .iter()
                .map(|a| AccountState {
                    id: a.id.clone(),
                    kind: a.kind,
                    balance: a.balance,
                    cost_basis: a.cost_basis.unwrap_or(0.0),
                    // A Roth IRA — SEP and SIMPLE Roths included — pays out
                    // contributions first; a Roth employer plan pays out
                    // pro rata, the way a taxable account realizes gains.
                    basis_first: a.kind == AccountKind::Roth
                        && matches!(
                            a.plan_type,
                            PlanType::Ira | PlanType::SepIra | PlanType::SimpleIra
                        ),
                    // Resolved once `simulate` has the whole plan in view.
                    early: Default::default(),
                    nonqualified: 0.0,
                    penalized: 0.0,
                })
                .collect(),
            clamps_reported: BTreeSet::new(),
            depleted: false,
            distribution_unallocated_reported: false,
            penalty_reported: false,
            floors_reported: BTreeSet::new(),
            magi_targets_reported: BTreeSet::new(),
            prior_balances: None,
            warnings: Warnings::default(),
            one_time: Vec::new(),
        }
    }
}

/// Where one period sits in time. Fixed before its steps run, and read-only
/// to all of them.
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

impl PeriodContext<'_> {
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

/// What a period accumulates as its steps run. Every field is nominal
/// dollars for that period alone.
#[derive(Debug, Default)]
pub(super) struct PeriodState {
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
    /// Gross required minimum distributions forced out of pre-tax accounts
    /// this period. Already counted inside `withdrawals` — this is the
    /// forced share of them, not an addition to them.
    pub required_distributions: f64,
    /// Interest accrued this period on Savings accounts — already added to
    /// their balances by `accrue_interest`, and taxed as ordinary income in
    /// this same period rather than deferred to withdrawal. Unlike other
    /// accounts' growth, a savings account's interest never sits unrealized.
    pub taxable_interest: f64,
    /// Qualified dividends paid this period, indexed parallel to
    /// `plan.accounts` and empty when no dividends were paid — already
    /// reinvested into their accounts' balances and cost basis by
    /// `accrue_dividends`, and taxed as long-term capital gain in this same
    /// period (#148). `grow` reads it back to take each account's dividend
    /// out of the return it applies.
    pub dividends: Vec<f64>,
    /// Total tax for the period.
    pub taxes: f64,
    /// The part of `taxes` the withdrawal gross-up added on top of the bill
    /// on `base_income` — what the drawdown reports as its marginal cost.
    /// Not an allocation: it is the only tax figure the engine actually
    /// computes separately, so it is the only split the snapshot can claim.
    pub withdrawal_taxes: f64,
    /// The part of `withdrawal_taxes` that is the early-withdrawal penalty.
    pub early_withdrawal_penalty: f64,
    /// The drawdown phase in force at the period's start, if any.
    pub drawdown_phase: Option<String>,
    pub surplus: f64,
    pub withdrawals: BTreeMap<AccountId, f64>,
    /// Market growth applied to post-flow balances this period, summed
    /// across accounts. Set by `grow()`, the last step.
    pub growth: f64,
    /// The period's income once `settle` is done with it: `base_income`, plus
    /// whatever the drawdown added. What `magi` reads.
    pub settled_income: IncomeBreakdown,
}

impl PeriodState {
    /// The period's income as the tax model sees it, before any
    /// discretionary drawdown. Pre-tax deferrals and HSA contributions
    /// reduce ordinary income, Roth employer money adds to it;
    /// Social Security is carried separately since it is only partially
    /// taxable.
    ///
    /// Ordinary income is **below zero** when HSA contributions exceed the
    /// other ordinary income so far — a year lived on withdrawals. That is
    /// the deduction still to be used: the drawdown adds to it, so the first
    /// dollars withdrawn are sheltered (#233). What the year's income never
    /// uses is lost, since the deduction does not carry to another year.
    ///
    /// This is the *single* definition of the period's income. The
    /// drawdown's gross-up in `settle` stacks on top of it rather than
    /// re-entering the brackets at $0 (#54).
    fn base_income(&self) -> IncomeBreakdown {
        IncomeBreakdown {
            // A required distribution — like a savings account's interest
            // and an employer's Roth money — is ordinary income added after
            // the clamp, not inside it: pre-tax deferrals offset earned
            // income, and a household deferring more than it earns must not
            // shelter unrelated income as a side effect.
            //
            // An HSA contribution may: its deduction asks for no earned
            // income (IRS Pub 969). So the clamp stops at minus the HSA
            // contributions, not at zero, which is `(pay - deferrals)
            // clamped at zero, less HSA`. It is written this way so that a
            // year whose pay covers both rounds exactly as it always did.
            ordinary: (self.income - self.ss_income - self.pretax_contributions)
                .max(-self.hsa_contributions)
                + self.required_distributions
                + self.taxable_interest
                + self.roth_employer_contributions,
            social_security: self.ss_income,
            // Qualified dividends take the long-term capital gains schedule,
            // and stack under any gain a withdrawal realizes on top of them.
            capital_gains: self.dividends.iter().sum(),
            ..Default::default()
        }
    }

    /// The year's modified adjusted gross income on the ACA definition,
    /// read off the income the period settled on — see
    /// `IncomeBreakdown::aca_magi`. An HSA deduction larger than the year's
    /// income leaves that below zero, and it is reported as zero, as Form
    /// 8962 line 3 enters it.
    fn magi(&self) -> f64 {
        self.settled_income.aca_magi().max(0.0)
    }

    fn snapshot(self, ctx: &PeriodContext, accounts: &[AccountState]) -> PeriodSnapshot {
        let magi = self.magi();
        PeriodSnapshot {
            period: ctx.period,
            period_start: ctx.start,
            balances: accounts.iter().map(|a| (a.id.clone(), a.balance)).collect(),
            net_worth: accounts.iter().map(|a| a.balance).sum(),
            income: self.income,
            income_by_stream: self.income_by_stream,
            expenses: self.expenses,
            expenses_by_stream: self.expenses_by_stream,
            taxes: self.taxes,
            withdrawal_taxes: self.withdrawal_taxes,
            early_withdrawal_penalty: self.early_withdrawal_penalty,
            drawdown_phase: self.drawdown_phase,
            contributions: self.contributions,
            contributions_by_account: self.contributions_by_account,
            employer_match: self.employer_match,
            one_time_contributions: self.one_time_contributions,
            required_distributions: self.required_distributions,
            surplus: self.surplus,
            withdrawals: self.withdrawals,
            growth: self.growth,
            magi,
            deflator: ctx.deflator(),
            deflator_end: ctx.deflator_end(),
        }
    }
}

/// Runs every step of one period against `state`, and snapshots the result.
pub(super) fn run(run: &RunContext, ctx: &PeriodContext, state: &mut RunState) -> PeriodSnapshot {
    let mut period = PeriodState {
        drawdown_phase: run.drawdown.phase(ctx.period).map(str::to_owned),
        ..Default::default()
    };
    accrue_streams(run, ctx, &mut period);
    contribute(run, ctx, &mut period, state);
    deposit_one_time(run, ctx, &mut period, state);
    distribute(run, ctx, &mut period, state);
    accrue_interest(run, ctx, &mut period, state);
    accrue_dividends(run, ctx, &mut period, state);
    mark_early_access(ctx, state);
    settle(run, ctx, &mut period, state);
    period.growth += grow(run, ctx, &period.dividends, state);
    state.prior_balances = Some(state.accounts.iter().map(|a| a.balance).collect());
    period.snapshot(ctx, &state.accounts)
}

/// Step 1 — accrue stream income and expenses, prorated by months active.
fn accrue_streams(run: &RunContext, ctx: &PeriodContext, period: &mut PeriodState) {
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
                period.income += amount;
                *period
                    .income_by_stream
                    .entry(stream.id.clone())
                    .or_insert(0.0) += amount;
                if resolved.source == StreamSource::SocialSecurity {
                    period.ss_income += amount;
                } else if let Some(owner) = &stream.owner {
                    *period.salary.entry(owner.clone()).or_insert(0.0) += amount;
                }
            }
            StreamDirection::Expense => {
                period.expenses += amount;
                *period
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
    run: &RunContext,
    ctx: &PeriodContext,
    period: &mut PeriodState,
    state: &mut RunState,
) {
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
                ctx.overlap(plan.sim_config.start, p.retirement),
            )
        })
        .collect();
    let inputs = contributions::Inputs {
        ctx,
        figures: run.figures,
        contributions: run.contributions,
        salary: &period.salary,
        working: &working,
    };
    let allowed = contributions::allowed_contributions(
        plan,
        &inputs,
        &mut state.clamps_reported,
        &mut state.warnings,
    );
    // The match is gated on what the employee actually deferred, so it is
    // resolved from the post-clamp figures rather than alongside them.
    let matched = contributions::employer_match(
        plan,
        &inputs,
        &allowed,
        &mut state.clamps_reported,
        &mut state.warnings,
    );

    for (idx, account) in plan.accounts.iter().enumerate() {
        // Employer dollars land in whichever account the destination routed
        // them to, so they are deposited alongside the employee's — and
        // that account's kind decides how they are taxed going in: pre-tax
        // not at all, Roth as income.
        let amount = allowed[idx] + matched[idx];
        if amount <= 0.0 {
            continue;
        }
        state.accounts[idx].balance += amount;
        // After-tax dollars in: a taxable account's basis, and a Roth's
        // contributions — what it can later pay out before 59½ free of tax
        // and penalty. Roth employer money counts too: it is taxed to the
        // employee going in, so it is not earnings coming out.
        if matches!(account.kind, AccountKind::Taxable | AccountKind::Roth) {
            state.accounts[idx].cost_basis += amount;
        }
        if matches!(
            account.kind,
            AccountKind::TraditionalPreTax | AccountKind::Hsa
        ) {
            period.pretax_contributions += allowed[idx];
        }
        // `matched[idx]` is always 0 here: the app has no employer money
        // into an HSA. If it gains some, it belongs in neither figure, as
        // with any pre-tax employer money — Pub 969 leaves it out of income
        // and gives no deduction for it.
        if account.kind == AccountKind::Hsa {
            period.hsa_contributions += allowed[idx];
        }
        if account.kind == AccountKind::Roth {
            period.roth_employer_contributions += matched[idx];
        }
        period.contributions += allowed[idx];
        if allowed[idx] > 0.0 {
            period
                .contributions_by_account
                .insert(account.id.clone(), allowed[idx]);
        }
        period.employer_match += matched[idx];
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
    run: &RunContext,
    ctx: &PeriodContext,
    period: &mut PeriodState,
    state: &mut RunState,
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
        let account = &mut state.accounts[resolved.account];
        account.balance += amount;
        if matches!(account.kind, AccountKind::Taxable | AccountKind::Roth) {
            account.cost_basis += amount;
        }
        let account_id = account.id.clone();
        period.one_time_contributions += amount;
        state.one_time.push(OneTimeInfo {
            account: account_id,
            id: entry.id.clone(),
            name: entry.name.clone(),
            period: ctx.period,
            amount,
        });
    }
}

/// Step 4 — force out each owner's required minimum distribution. See
/// `required_distributions` for the conventions; the gross lands in
/// `withdrawals` alongside discretionary draws and in `base_income` as
/// ordinary income, so `settle` taxes it with everything else in one pass.
fn distribute(
    run: &RunContext,
    ctx: &PeriodContext,
    period: &mut PeriodState,
    state: &mut RunState,
) {
    // No prior period, no prior year-end balance to divide.
    let Some(prior) = state.prior_balances.as_deref() else {
        return;
    };
    for (idx, required) in required_distributions::required(run.plan, ctx, prior)
        .into_iter()
        .enumerate()
    {
        // The requirement is computed on last period's closing balance; this
        // period's own flows may have left less than that in the account.
        let amount = required.min(state.accounts[idx].balance);
        if amount <= 0.0 {
            continue;
        }
        state.accounts[idx].balance -= amount;
        period.required_distributions += amount;
        *period
            .withdrawals
            .entry(state.accounts[idx].id.clone())
            .or_insert(0.0) += amount;
    }
}

/// Step 5 — accrue interest on Savings accounts and tax it this same
/// period, unlike every other account's growth, which stays unrealized
/// until it is withdrawn. Runs before `settle` so the interest is in
/// `base_income` for the period's one tax pass, not a second one; runs
/// after `distribute` so a forced distribution redeposited into this same
/// account this period does not itself earn interest before it has arrived.
///
/// `AccountKind::Savings` is the *only* switch: this step and `grow` are
/// exact complements over it, so every account is priced by one of them and
/// none by both. Before #129 this step additionally required an
/// `AllocationRef::Cash`, which meant a Savings account carrying a named
/// preset was skipped here *and* skipped by `grow` — it sat flat forever.
///
/// The rate comes from the plan's assumptions rather than from
/// `run.returns`, so a savings account stays risk-free across Monte Carlo
/// paths, exactly as a fixed cash rate did.
fn accrue_interest(
    run: &RunContext,
    ctx: &PeriodContext,
    period: &mut PeriodState,
    state: &mut RunState,
) {
    for (idx, account) in run.plan.accounts.iter().enumerate() {
        if account.kind != AccountKind::Savings {
            continue;
        }
        // Scaled to the period for the same reason `grow` is: this is the
        // savings account's whole return, and a stub period earns its own
        // months of it.
        let rate = compound(
            run.plan
                .assumptions
                .strategy_returns
                .rate_for(account.allocation),
            ctx.fraction,
        );
        let balance = &mut state.accounts[idx].balance;
        if *balance <= 0.0 || rate <= 0.0 {
            continue;
        }
        let interest = *balance * rate;
        *balance += interest;
        period.taxable_interest += interest;
        period.growth += interest;
    }
}

/// Step 6 — pay each Taxable account's qualified dividends, reinvest them,
/// and tax them this same period (#148). The `accrue_interest` shape one
/// account kind over, with two differences that follow from what a dividend
/// is:
///
/// - It is taxed as **capital gain**, not ordinary income: qualified
///   dividends take the long-term schedule.
/// - It is part of the account's total return, not in addition to it. The
///   dividend is reinvested here, at `Assumptions::dividend_yield` on the
///   balance as it stands before `settle`, and `grow` takes it back out
///   before applying the period's whole return. Balances therefore come out
///   exactly where they would without this step, for any pattern of flows.
///   What changes is the account's cost basis, which rises by the dividend
///   — those dollars have been taxed once and must not be taxed again as
///   gain on withdrawal — and the period's tax bill, which now pays for
///   them out of household cash or a withdrawal.
///
/// The net effect is the time value of paying the tax on the yield every
/// year instead of at withdrawal, not the full yield times the rate: the
/// basis step-up hands most of it back later.
///
/// Like interest, the yield comes from the plan's assumptions rather than
/// `run.returns`, so it does not vary across Monte Carlo paths — a bad year
/// lowers the price return, not the dividend. A yield of 0.0 skips the step
/// entirely, so the projection is bit-for-bit what it was before it existed.
fn accrue_dividends(
    run: &RunContext,
    ctx: &PeriodContext,
    period: &mut PeriodState,
    state: &mut RunState,
) {
    // Scaled to the period for the same reason `grow` is.
    let rate = compound(run.plan.assumptions.dividend_yield, ctx.fraction);
    if rate <= 0.0 {
        return;
    }
    period.dividends = state
        .accounts
        .iter_mut()
        .map(|account| {
            if account.kind != AccountKind::Taxable || account.balance <= 0.0 {
                return 0.0;
            }
            let dividend = account.balance * rate;
            account.balance += dividend;
            account.cost_basis += dividend;
            period.growth += dividend;
            dividend
        })
        .collect();
}

/// Step 7 — mark, on each account, the share of this period's withdrawals
/// that would come before its owner may take them freely: the
/// non-qualified share (a Roth's earnings are ordinary income) and the
/// penalized share (the 10% additional tax). The drawdown reads both when
/// it classifies a withdrawn dollar. See `early_access`.
fn mark_early_access(ctx: &PeriodContext, state: &mut RunState) {
    for account in &mut state.accounts {
        (account.nonqualified, account.penalized) = account.early.shares(ctx.start, ctx.end);
    }
}

/// Steps 8 and 9 — tax the period's income, then invest what is left over
/// or draw down the shortfall (grossed up through the tax model).
///
/// One tax pass, not two. The drawdown grosses itself up against the same
/// `base_income` taxed here and reports only what it *adds*, so a period's
/// dollars meet the progressive schedule once, in one stack.
fn settle(run: &RunContext, ctx: &PeriodContext, period: &mut PeriodState, state: &mut RunState) {
    let base = period.base_income();
    period.settled_income = base;
    let income_tax = run.tax.tax(&base, ctx.period).tax;
    period.taxes = income_tax;

    // A required distribution is cash in hand: it has already left the
    // pre-tax account, so it funds this period's spending before anything
    // else has to be sold.
    let cash = period.income + period.required_distributions
        - period.contributions
        - income_tax
        - period.expenses;
    // Always the raw household leftover, invested or not — this keeps
    // cash-conservation checks (income = outflow + surplus) true regardless
    // of the sweep boundary below.
    period.surplus = cash.max(0.0);
    if cash >= 0.0 {
        // The surplus branch never reaches the tax model: reinvested dollars
        // are after-tax cash landing in a taxable account, and the gain they
        // go on to earn is taxed when it is withdrawn. There is no second
        // pass here to collapse.
        //
        // What gets reinvested is where the sweep boundary stops. Ordinary
        // surplus is income that never entered an account, so leaving it
        // uninvested costs the projection nothing it ever had. A required
        // distribution is the opposite case: the money is already out of the
        // pre-tax balance, and if nothing receives it net worth falls by the
        // full distribution every year — the engine would delete real wealth
        // and report the resulting shortfall as a failed plan. So the forced
        // share is reinvested unconditionally, and only the rest answers to
        // the boundary.
        //
        // The forced share is capped at the surplus rather than being the
        // whole distribution: RMD dollars fund spending like any other
        // income, and a household that spent theirs has nothing left to
        // redeposit.
        let forced = period.surplus.min(period.required_distributions);
        // The sweep starts with the first period that *begins* on or after
        // the boundary. A retirement falling mid-period leaves that period
        // part working, and its surplus part current spending; waiting for
        // the next one keeps money the household has already spent out of
        // the portfolio, which is the whole reason the boundary exists.
        let sweeping = run.sweep_from.is_some_and(|month| ctx.start >= month);
        let reinvested = if sweeping { period.surplus } else { forced };
        if reinvested > 0.0 {
            match run.reinvest_into.map(|idx| &mut state.accounts[idx]) {
                Some(destination) => {
                    destination.balance += reinvested;
                    // Only a Taxable account tracks cost basis — without it
                    // these after-tax dollars would be taxed a second time
                    // as gain when they are withdrawn. A Savings account
                    // needs no basis: every dollar in it is already taxed,
                    // and stays untaxed on withdrawal regardless.
                    if destination.kind == AccountKind::Taxable {
                        destination.cost_basis += reinvested;
                    }
                }
                None if forced > 0.0 => {
                    if !state.distribution_unallocated_reported {
                        state.distribution_unallocated_reported = true;
                        state
                            .warnings
                            .push(SimWarning::RequiredDistributionUnallocated {
                                period: ctx.period,
                            });
                    }
                }
                None => state.warnings.push(SimWarning::SurplusUnallocated),
            }
        }
        return;
    }

    let needed = -cash;
    let result = run
        .drawdown
        .withdraw(needed, &mut state.accounts, run.tax, &base, ctx.period);
    // `result.tax` is the *marginal* cost of the withdrawal over `base`, so
    // this addition is the period's whole bill, counted once.
    period.taxes += result.tax;
    period.withdrawal_taxes = result.tax;
    period.settled_income = result.income;
    period.early_withdrawal_penalty = result.penalty;
    if result.penalty > 0.0 && !state.penalty_reported {
        state.penalty_reported = true;
        state
            .warnings
            .push(SimWarning::EarlyWithdrawalPenalty { period: ctx.period });
    }
    for account in result.floors_released {
        if state.floors_reported.insert(account.clone()) {
            state.warnings.push(SimWarning::FloorReleased {
                account,
                period: ctx.period,
            });
        }
    }
    if let Some(miss) = result.magi_target_missed {
        if state
            .magi_targets_reported
            .insert((miss.phase.clone(), miss.reason))
        {
            state.warnings.push(SimWarning::MagiTargetExceeded {
                phase: miss.phase,
                period: ctx.period,
                target: miss.target,
                magi: miss.magi,
                reason: miss.reason,
            });
        }
    }
    // Merged, not assigned: a forced distribution may already have taken
    // something from these same accounts this period.
    for (id, amount) in result.gross_by_account {
        *period.withdrawals.entry(id).or_insert(0.0) += amount;
    }
    // Relative epsilon: the gross-up iteration converges to within ~1e-9 of
    // the need, so anything meaningfully short is real.
    if !state.depleted && result.net < needed - needed.max(1.0) * 1e-6 {
        state.depleted = true;
        state
            .warnings
            .push(SimWarning::DepletedFunds { period: ctx.period });
    }
}

/// Step 10 — apply market growth to post-flow balances. Returns the total
/// dollar growth across accounts, in nominal dollars.
///
/// Savings accounts are skipped: `accrue_interest` already grew and taxed
/// them earlier this same period, so growing them again here would both
/// double the balance's growth and never tax the second helping.
///
/// `dividends` — what `accrue_dividends` already paid into each account
/// this period — comes out of the balance before the return is applied, so
/// a dividend is the part of the total return paid early rather than an
/// addition to it: `(post - dividend) * (1 + r)` is exactly the balance the
/// account would reach with no dividend step at all.
fn grow(run: &RunContext, ctx: &PeriodContext, dividends: &[f64], state: &mut RunState) -> f64 {
    let period_returns = run.returns.returns_for(ctx.period, run.path_id);
    let mut growth = 0.0;
    for (idx, account) in run.plan.accounts.iter().enumerate() {
        if account.kind == AccountKind::Savings {
            continue;
        }
        // Total: a named strategy reads this period's draw, and a fixed rate
        // prices itself. See `StrategyRates::rate_for`.
        let rate = period_returns.rate_for(account.allocation);
        let balance = &mut state.accounts[idx].balance;
        let pre = *balance;
        // Floored at zero: a withdrawal this period may already have spent
        // the dividend itself.
        let invested = match dividends.get(idx) {
            Some(&dividend) if dividend > 0.0 => (pre - dividend).max(0.0),
            _ => pre,
        };
        // Scaled to the period, not to the calendar year: a stub first
        // period (a plan that starts in September) earns its own months of
        // return and no more.
        *balance = invested * (1.0 + compound(rate, ctx.fraction));
        growth += *balance - pre;
    }
    growth
}
