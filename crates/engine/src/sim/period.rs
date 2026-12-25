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
//! Everything here depends on the path: a balance, a return, or the tax
//! bill they lead to. What is the same on every path — income, spending,
//! contributions, one-time deposits — was worked out beforehand by
//! `sim::planning`, and arrives as a `PlannedPeriod`.
//!
//! What the steps are given, by lifetime:
//!
//! - `RunContext` — fixed for the whole path: the planned run and the
//!   strategies.
//! - `RunState` — carried from period to period: balances, the dedup sets
//!   behind the warnings, and the warnings themselves.
//! - `PlannedPeriod` / `PeriodState` — one period's fixed part, shared by
//!   every path, and what this path accumulates on top of it.

use std::collections::{BTreeMap, BTreeSet};

use crate::model::{AccountId, AccountKind, Plan, PlanType};
use crate::strategies::{AccountState, DrawdownStrategy, IncomeBreakdown, ReturnModel, TaxModel};

use super::planning::{PeriodContext, PlannedFlows, PlannedPeriod, PlannedRun};
use super::{compound, required_distributions, MagiOverrun, PeriodSnapshot, SimWarning};

/// The warnings collected over a run, deduplicated on push.
///
/// A plain `Vec` plus a closure worked while every push happened inside the
/// loop body; a closure cannot cross a function boundary, and open-coding
/// the `contains` check in each extracted step is how the check gets
/// forgotten in the next one.
#[derive(Clone, Debug, Default)]
pub(super) struct Warnings(Vec<SimWarning>);

impl Warnings {
    pub(super) fn push(&mut self, warning: SimWarning) {
        if !self.0.contains(&warning) {
            self.0.push(warning);
        }
    }

    pub(super) fn iter(&self) -> impl Iterator<Item = &SimWarning> {
        self.0.iter()
    }

    pub(super) fn into_vec(self) -> Vec<SimWarning> {
        self.0
    }
}

/// Everything fixed for one path. Read-only to every step.
pub(super) struct RunContext<'a> {
    pub planned: &'a PlannedRun<'a>,
    pub returns: &'a dyn ReturnModel,
    pub tax: &'a dyn TaxModel,
    pub drawdown: &'a dyn DrawdownStrategy,
    pub path_id: u64,
}

/// What one period hands to the next. Each path starts from its own copy of
/// `PlannedRun::opening`.
#[derive(Clone)]
pub(super) struct RunState {
    pub accounts: Vec<AccountState>,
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
                    // Resolved once `PlannedRun::new` has the whole plan in view.
                    early: Default::default(),
                    nonqualified: 0.0,
                    penalized: 0.0,
                })
                .collect(),
            depleted: false,
            distribution_unallocated_reported: false,
            penalty_reported: false,
            floors_reported: BTreeSet::new(),
            magi_targets_reported: BTreeSet::new(),
            prior_balances: None,
            warnings: Warnings::default(),
        }
    }
}

/// What a period accumulates on one path as its steps run, on top of its
/// `PlannedFlows`. Every field is nominal dollars for that period alone.
#[derive(Debug, Default)]
pub(super) struct PeriodState {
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
    fn base_income(&self, flows: &PlannedFlows) -> IncomeBreakdown {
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
            ordinary: (flows.income - flows.ss_income - flows.pretax_contributions)
                .max(-flows.hsa_contributions)
                + self.required_distributions
                + self.taxable_interest
                + flows.roth_employer_contributions,
            social_security: flows.ss_income,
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
}

/// One period as a path leaves it, for a `Recorder` to keep what it needs.
pub(super) struct FinishedPeriod<'a> {
    pub planned: &'a PlannedPeriod<'a>,
    pub period: PeriodState,
    /// Closing balances, in plan account order.
    pub accounts: &'a [AccountState],
}

impl FinishedPeriod<'_> {
    pub(super) fn net_worth(&self) -> f64 {
        self.accounts.iter().map(|a| a.balance).sum()
    }

    /// Gross withdrawals from every account, required distributions
    /// included. Summed in account-id order, which is the order a snapshot
    /// lists them in: another order can move the last digit.
    pub(super) fn withdrawals(&self) -> f64 {
        self.period.withdrawals.values().sum()
    }

    pub(super) fn snapshot(self, drawdown_phase: Option<String>) -> PeriodSnapshot {
        let net_worth = self.net_worth();
        let magi = self.period.magi();
        let FinishedPeriod {
            planned,
            period,
            accounts,
        } = self;
        let flows = &planned.flows;
        PeriodSnapshot {
            period: planned.ctx.period,
            period_start: planned.ctx.start,
            balances: accounts.iter().map(|a| (a.id.clone(), a.balance)).collect(),
            net_worth,
            income: flows.income,
            income_by_stream: flows.income_by_stream.clone(),
            expenses: flows.expenses,
            expenses_by_stream: flows.expenses_by_stream.clone(),
            taxes: period.taxes,
            withdrawal_taxes: period.withdrawal_taxes,
            early_withdrawal_penalty: period.early_withdrawal_penalty,
            drawdown_phase,
            contributions: flows.contributions,
            contributions_by_account: flows.contributions_by_account.clone(),
            employer_match: flows.employer_match,
            one_time_contributions: flows.one_time_contributions,
            required_distributions: period.required_distributions,
            surplus: period.surplus,
            withdrawals: period.withdrawals,
            growth: period.growth,
            magi,
            deflator: planned.deflator,
            deflator_end: planned.deflator_end,
        }
    }
}

/// Runs one planned period on one path: deposits what the plan puts in, then
/// every step that depends on the path.
pub(super) fn run(run: &RunContext, planned: &PlannedPeriod, state: &mut RunState) -> PeriodState {
    let ctx = &planned.ctx;
    let mut period = PeriodState::default();
    deposit_planned(planned, state);
    distribute(run, ctx, &mut period, state);
    accrue_interest(run, ctx, &mut period, state);
    accrue_dividends(run, ctx, &mut period, state);
    mark_early_access(ctx, state);
    settle(run, planned, &mut period, state);
    period.growth += grow(run, ctx, &period.dividends, state);
    state.prior_balances = Some(state.accounts.iter().map(|a| a.balance).collect());
    period
}

/// Steps 1 to 3 as a path sees them: the planned deposits land, and what
/// planning the period reported is reported here, ahead of this path's own
/// warnings for the period.
fn deposit_planned(planned: &PlannedPeriod, state: &mut RunState) {
    for warning in planned.warnings.iter() {
        state.warnings.push(warning.clone());
    }
    for deposit in &planned.deposits {
        let account = &mut state.accounts[deposit.account];
        account.balance += deposit.amount;
        if deposit.adds_basis {
            account.cost_basis += deposit.amount;
        }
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
    for (idx, required) in required_distributions::required(run.planned.plan, ctx, prior)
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
    for (idx, account) in run.planned.plan.accounts.iter().enumerate() {
        if account.kind != AccountKind::Savings {
            continue;
        }
        // Scaled to the period for the same reason `grow` is: this is the
        // savings account's whole return, and a stub period earns its own
        // months of it.
        let rate = compound(
            run.planned
                .plan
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
    let rate = compound(run.planned.plan.assumptions.dividend_yield, ctx.fraction);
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
fn settle(
    run: &RunContext,
    planned: &PlannedPeriod,
    period: &mut PeriodState,
    state: &mut RunState,
) {
    let PlannedPeriod { ctx, flows, .. } = planned;
    let base = period.base_income(flows);
    period.settled_income = base;
    let income_tax = run.tax.tax(&base, ctx.period).tax;
    period.taxes = income_tax;

    // A required distribution is cash in hand: it has already left the
    // pre-tax account, so it funds this period's spending before anything
    // else has to be sold.
    let cash = flows.income + period.required_distributions
        - flows.contributions
        - income_tax
        - flows.expenses;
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
        let sweeping = run
            .planned
            .sweep_from
            .is_some_and(|month| ctx.start >= month);
        let reinvested = if sweeping { period.surplus } else { forced };
        if reinvested > 0.0 {
            match run
                .planned
                .reinvest_into
                .map(|idx| &mut state.accounts[idx])
            {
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
    for (idx, account) in run.planned.plan.accounts.iter().enumerate() {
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
