//! Resolving what actually goes into each account in a period, and holding
//! it to the statutory limits.
//!
//! ### Dated entries
//!
//! An account carries a list of `Contribution` entries, each a rule over a
//! window bounded like a cash-flow stream. `simulate` resolves the
//! boundaries to months once, up front; this module prorates each entry by
//! how much of the period its window covers (`active`), sums the entries per
//! account, and clamps the account. Nothing here asks whether the owner is
//! still working: the entry's `end` is the single source of truth for when
//! the owner's own contributions stop (`sim::planning` cuts it short only
//! for an owner who dies before retiring, #234), and the migrated default
//! (`AtRetirement(owner)`) reproduces the old behaviour exactly. The
//! working share survives only where salary is genuinely the thing being
//! bounded — the percent-of-salary ratio below, the employer match, and the
//! 415(c) cap.
//!
//! ### The three contribution modes
//!
//! `ContributionRule` says what the owner *intends*; this module turns that
//! into dollars for a concrete period:
//!
//! - `PercentOfSalary` resolves against the owner's gross salary for the
//!   period, so it rises with the salary and holds its real value. The
//!   salary is already prorated to the months the owner worked, so the entry
//!   is scaled by `min(1, active / working_share)` — months of salary the
//!   entry covers over months of salary earned — rather than by `active`
//!   again, which would dock a partial year twice. A full year gives 1; an
//!   entry ending at retirement gives 1 in the retirement year; an entry
//!   starting in July gives ½.
//! - `FlatAmount` is nominal by default — the same dollars every year, which
//!   is what a fixed standing transfer actually does — times `active`.
//! - `FederalMaximum` resolves against the indexed limit table, including
//!   the owner's catch-up tier, times `active`. Stored as intent, so it
//!   stays correct as limits index and the owner ages.
//!
//! ### Escalation
//!
//! Two of the three modes carry an optional way of changing over time, each
//! shaped like the mode it sits in and neither a general schedule DSL:
//!
//! - `PercentOfSalary::step_up` is 401(k) auto-escalation — "10% now, up a
//!   point a year until 15%". `escalated` below is the whole of it, and it
//!   counts whole years from the **entry's** resolved start, so an entry
//!   that opens in 2029 steps from 2029.
//! - `FlatAmount::growth` is a standing transfer the owner actually raises.
//!   It grows from **plan** start under `growth_factor`, the same
//!   convention a stream's `annual_amount` follows — which is what makes
//!   `Inflation` mean "holds today's buying power" rather than "holds the
//!   buying power of whichever year the entry happens to begin".
//!
//! `FederalMaximum` needs neither: the statutory table already indexes and
//! steps up at 50 and 60.
//!
//! ### Which bucket an account lands in
//!
//! `Account::plan_type` says so directly. Before #32 the bucket was inferred
//! from whichever statutory figure the account's typed limit sat nearer,
//! which mis-bucketed a 457(b) and any hand-typed limit near neither figure.
//! The engine now owns the limits outright and reads the bucket from a
//! field.
//!
//! Limits are granted **per person per year**, shared across every account
//! in the same bucket — not per account. IRA limits are a genuinely separate
//! bucket, shared across that person's traditional and Roth IRAs. Clamping
//! per account would let one person defer the limit twice over, overstating
//! both the ending balance and the pre-tax deduction. An account with
//! `PlanType::None` is uncapped and joins no bucket — that is what a taxable
//! brokerage is.
//!
//! The one bucket not held per person is a **family-coverage HSA**
//! (`PlanType::HsaFamily`). IRC 223(b)(5) gives a married couple one family
//! limit between them, not one each, so every family-coverage HSA in the
//! plan draws on a single household figure, in plan account order like any
//! other bucket. Each owner's age-55 catch-up is still theirs alone and can
//! only go into their own HSA, so it is a per-person bucket beside it, and
//! an account spends its owner's catch-up before the shared figure — the
//! order that leaves the most room for the other spouse. Two family HSAs
//! both at `FederalMaximum` therefore give the first the whole figure and
//! the second only its catch-up, with the usual clamp warning, which is
//! what the statute allows.
//!
//! The cap is the statutory annual figure scaled to the period length, and
//! **not** to the share of the period the owner worked: the statute does not
//! prorate a limit for a partial year, and an IRA funded after retirement (a
//! spousal IRA on the working spouse's compensation) needs a non-zero cap.
//!
//! ### Allocation order
//!
//! When a person's accounts collectively ask for more than the shared cap,
//! room is handed out **in plan account order**: the first account listed
//! fills first, and later accounts get whatever is left. This is
//! deterministic, matches the order the user sees under Inputs (so
//! reordering accounts is the control), and is stable from period to period.
//!
//! ### Why this runs per period
//!
//! It used to be resolved once for the whole run, because a flat nominal
//! contribution against a flat nominal limit gives the same answer every
//! year. Neither is flat any more — salaries grow, limits index, catch-up
//! tiers turn on with age, and entries start and stop — so the split is
//! genuinely a function of the period. It is not a function of the path, so
//! `sim::planning` asks once per period however many paths share the answer.
//! Clamp warnings are therefore
//! deduplicated by account: only the first period in which an account is
//! held back is reported.

use std::collections::{BTreeMap, BTreeSet};

use crate::model::{
    hsa_catch_up, AccountId, AccountKind, ContributionRule, EmployerMatch, MatchDestination,
    PersonId, Plan, PlanType, StepUp, TaxFigures, YearMonth,
};

use super::period::Warnings;
use super::planning::{PeriodContext, ResolvedContribution};
use super::{growth_factor, SimWarning};

/// What contribution resolution needs beyond the period's time coordinates:
/// the dated entries, who earned what, and who was still working.
pub(super) struct Inputs<'a> {
    pub ctx: &'a PeriodContext<'a>,
    /// The statutory limits every bucket is clamped to.
    pub figures: &'a TaxFigures,
    /// Every account's entries, boundaries resolved, in plan account order.
    pub contributions: &'a [ResolvedContribution<'a>],
    /// Gross salary accrued this period per person: their income streams,
    /// already grown and prorated, excluding Social Security.
    pub salary: &'a BTreeMap<PersonId, f64>,
    /// Share of this period each person is still working.
    pub working: &'a BTreeMap<PersonId, f64>,
}

impl Inputs<'_> {
    /// This period's share of an annual figure for `owner`, zero once they
    /// have retired. Bounds the salary-linked figures — the employer match
    /// and the 415(c) cap — not the owner's own entries, which carry their
    /// own windows.
    fn prorate(&self, owner: &PersonId) -> f64 {
        self.ctx.fraction * self.working.get(owner).copied().unwrap_or(0.0)
    }
}

/// The percentage in force for a period, given the entry's escalation.
///
/// `min(cap, percent + points_per_year × whole years since the entry's
/// start)`. Whole years, not a fraction: a plan document escalates on an
/// anniversary, not continuously. Counting from the *entry's* resolved
/// start rather than the plan's is what makes "open a Roth in 2029 at 5%,
/// up a point a year" step from 2029 — and it means an entry that has not
/// begun yet (`period_start` before it) is still at its starting
/// percentage rather than a negative number of steps below it.
fn escalated(
    percent: f64,
    step_up: Option<StepUp>,
    start: YearMonth,
    period_start: YearMonth,
) -> f64 {
    let Some(step_up) = step_up else {
        return percent;
    };
    let years = (start.months_until(period_start).max(0) / 12) as f64;
    (percent + step_up.points_per_year * years).min(step_up.cap)
}

/// Nominal dollars each account receives this period, indexed parallel to
/// `plan.accounts`. Pushes one `ContributionClamped` warning per account
/// that had to give something up, the first time it happens.
pub(super) fn allowed_contributions(
    plan: &Plan,
    inputs: &Inputs,
    reported: &mut BTreeSet<AccountId>,
    warnings: &mut Warnings,
) -> Vec<f64> {
    // Bucket capacity for this period, per person.
    let mut remaining: BTreeMap<(PersonId, PlanType), f64> = BTreeMap::new();
    let limit_for = |plan: &Plan, owner: &PersonId, plan_type: PlanType| -> Option<f64> {
        let person = plan.person(owner)?;
        inputs.figures.annual_limit(
            plan_type,
            inputs.ctx.year - person.birth.year,
            inputs.ctx.year,
            inputs.ctx.prices,
        )
    };

    // What each account asks for: its entries, each prorated by the share
    // of this period its window covers, summed. An entry outside its window
    // contributes nothing and cannot be reported as clamped.
    let mut requested = vec![0.0; plan.accounts.len()];
    for resolved in inputs.contributions {
        let account = &plan.accounts[resolved.account];
        let active = inputs.ctx.overlap(resolved.start, resolved.end);
        if active <= 0.0 {
            continue;
        }
        let amount = match resolved.entry.rule {
            // Grown from *plan* start, the stream convention: an
            // inflation-growing amount is entered in simulation-start
            // dollars, so it means the same thing whenever the entry
            // begins. `GrowthRule::None`, the default, is the flat nominal
            // transfer and leaves the factor at 1.
            ContributionRule::FlatAmount { amount, growth } => {
                amount.max(0.0)
                    * growth_factor(growth, inputs.ctx.prices, 0.0, inputs.ctx.years_elapsed)
                    * active
                    * inputs.ctx.fraction
            }
            // Percent of salary *earned*, not of the period: the salary is
            // already grown and prorated to the owner's working months, so
            // the entry's share of it is its overlap with those months —
            // `active` over the working share, capped at all of it. With no
            // working months there is no salary for a percentage to be of,
            // whatever owned income streams (a pension) the period holds.
            ContributionRule::PercentOfSalary { percent, step_up } => {
                let working = inputs.working.get(&account.owner).copied().unwrap_or(0.0);
                if working <= 0.0 {
                    0.0
                } else {
                    let salary = inputs.salary.get(&account.owner).copied().unwrap_or(0.0);
                    let percent = escalated(percent, step_up, resolved.start, inputs.ctx.start);
                    percent.max(0.0) * salary * (active / working).min(1.0)
                }
            }
            // A taxable account has no federal maximum; validation
            // rejects that combination, so the fallback only guards a
            // hand-edited plan file.
            ContributionRule::FederalMaximum => {
                limit_for(plan, &account.owner, account.plan_type).unwrap_or(0.0)
                    * active
                    * inputs.ctx.fraction
            }
        };
        requested[resolved.account] += amount;
    }

    // Bucket capacity: the annual figure scaled to the period length only.
    // Not scaled by the owner's working share — see the module docs. A
    // family-coverage HSA's room is the household's shared figure plus its
    // owner's catch-up, held apart so neither spills into the other.
    let mut family_room = inputs
        .figures
        .hsa_family_limit(inputs.ctx.year, inputs.ctx.prices)
        * inputs.ctx.fraction;
    for account in &plan.accounts {
        let cap = match account.plan_type {
            PlanType::None => continue,
            PlanType::HsaFamily => plan
                .person(&account.owner)
                .map_or(0.0, |p| hsa_catch_up(inputs.ctx.year - p.birth.year)),
            plan_type => limit_for(plan, &account.owner, plan_type).unwrap_or(0.0),
        };
        remaining
            .entry((account.owner.clone(), account.plan_type))
            .or_insert(cap * inputs.ctx.fraction);
    }

    let mut allowed = Vec::with_capacity(plan.accounts.len());
    for (account, requested) in plan.accounts.iter().zip(requested) {
        let granted = match remaining.get_mut(&(account.owner.clone(), account.plan_type)) {
            None => requested,
            Some(room) => {
                let own = requested.min(*room);
                *room -= own;
                let shared = if account.plan_type == PlanType::HsaFamily {
                    (requested - own).min(family_room)
                } else {
                    0.0
                };
                family_room -= shared;
                own + shared
            }
        };
        if granted < requested - 1e-6 && reported.insert(account.id.clone()) {
            warnings.push(SimWarning::ContributionClamped {
                account: account.id.clone(),
                period: inputs.ctx.period,
                requested,
                allowed: granted,
            });
        }
        allowed.push(granted);
    }
    allowed
}

/// Where matched dollars land for the match declared on `source`.
///
/// An account the user named (`deposit_into`, #175) wins outright.
/// Validation has already held it to the owner's employer plans and to the
/// kind `destination` names, so it is found here and nothing else is asked.
///
/// Otherwise the destination is a tax treatment, and in this model tax
/// treatment is `AccountKind` — so the money has to end up in an account of
/// the matching kind, not merely be labelled. Pre-tax dollars parked in a
/// Roth account would be withdrawn untaxed, and the error compounds for
/// decades.
///
/// The declared account is preferred when its kind already agrees, which is
/// the ordinary case (a traditional 401(k) with a pre-tax match). Otherwise
/// the owner's first other employer-plan account of the right kind receives
/// it — plan order again. That is the pre-#175 rule, kept as the default so
/// a saved plan projects as it did; the editor names the account it picks.
fn match_target(plan: &Plan, source: usize, employer: &EmployerMatch) -> Option<usize> {
    if let Some(id) = &employer.deposit_into {
        return plan.accounts.iter().position(|a| &a.id == id);
    }
    let wanted = match employer.destination {
        MatchDestination::PreTax => AccountKind::TraditionalPreTax,
        MatchDestination::Roth => AccountKind::Roth,
    };
    let account = &plan.accounts[source];
    if account.kind == wanted {
        return Some(source);
    }
    plan.accounts.iter().position(|a| {
        a.owner == account.owner && a.plan_type == PlanType::EmployerPlan && a.kind == wanted
    })
}

/// The fraction of salary the employer adds *as a match*, given how much of
/// their salary the employee deferred. Tiers apply in order, each consuming
/// deferral percentage until it runs out. The non-elective share is not
/// here: it is not a function of the deferral at all.
fn matched_fraction(tiers: &[crate::model::MatchTier], deferral_percent: f64) -> f64 {
    let mut remaining = deferral_percent.max(0.0);
    let mut matched = 0.0;
    for tier in tiers {
        if remaining <= 0.0 {
            break;
        }
        let used = remaining.min(tier.employee_percent.max(0.0));
        matched += used * tier.match_percent.max(0.0);
        remaining -= used;
    }
    matched
}

/// Employer contributions per account for this period, indexed parallel to
/// `plan.accounts` — so entry `i` is what account `i` *receives*, which is
/// not necessarily the account the formula was declared on.
///
/// The employer's fraction of salary is the sum of two parts, and only the
/// second is gated on the employee:
///
/// - `nonelective_percent` is paid on salary alone — safe-harbor
///   non-elective or profit-sharing money, which a plan document pays
///   whether or not the employee defers a cent. Someone contributing
///   nothing still receives it.
/// - the `tiers` are matched against the employee's own deferral
///   percentage, derived from what actually went in (`employee`, the
///   post-clamp figures from `allowed_contributions`) rather than from what
///   the account asked for — so a `FlatAmount` or `FederalMaximum`
///   contribution still produces an effective percentage for the tiers to
///   bite on, and an employee whose deferral was clamped is matched on the
///   clamped figure.
///
/// Both are bound to salary, which is already prorated to the months the
/// owner worked, so both stop when the paychecks do.
///
/// Employer dollars are **not** subject to the elective-deferral limit —
/// that is the failure mode this exists to prevent. They are held to the
/// 415(c) annual-additions cap instead, shared with the employee's own
/// deferrals.
pub(super) fn employer_match(
    plan: &Plan,
    inputs: &Inputs,
    employee: &[f64],
    reported: &mut BTreeSet<AccountId>,
    warnings: &mut Warnings,
) -> Vec<f64> {
    let mut matched = vec![0.0; plan.accounts.len()];
    if !plan.accounts.iter().any(|a| a.employer_match.is_some()) {
        return matched;
    }

    // Deferral percentage is a property of the person across all their
    // employer plans: splitting deferrals between a Roth and a traditional
    // 401(k) at one employer still earns one match on the combined figure.
    let mut deferrals: BTreeMap<PersonId, f64> = BTreeMap::new();
    for (account, amount) in plan.accounts.iter().zip(employee) {
        if account.plan_type == PlanType::EmployerPlan {
            *deferrals.entry(account.owner.clone()).or_insert(0.0) += amount;
        }
    }

    for (idx, account) in plan.accounts.iter().enumerate() {
        let Some(employer) = &account.employer_match else {
            continue;
        };
        let salary = inputs.salary.get(&account.owner).copied().unwrap_or(0.0);
        if salary <= 0.0 || inputs.prorate(&account.owner) <= 0.0 {
            continue;
        }
        let deferral_percent = deferrals.get(&account.owner).copied().unwrap_or(0.0) / salary;
        let fraction = employer.nonelective_percent.max(0.0)
            + matched_fraction(&employer.tiers, deferral_percent);
        let amount = fraction * salary;
        if amount <= 0.0 {
            continue;
        }
        match match_target(plan, idx, employer) {
            Some(target) => matched[target] += amount,
            None if reported.insert(format!("match:{}", account.id)) => {
                warnings.push(SimWarning::MatchUnallocated {
                    account: account.id.clone(),
                });
            }
            None => {}
        }
    }

    clamp_to_annual_additions(plan, inputs, employee, &mut matched, reported, warnings);
    matched
}

/// Hold each person's total annual additions — their own deferrals plus the
/// match — to the 415(c) cap, trimming the match in plan order. Only the
/// match gives way: the employee's deferrals were already allowed under
/// their own limit.
fn clamp_to_annual_additions(
    plan: &Plan,
    inputs: &Inputs,
    employee: &[f64],
    matched: &mut [f64],
    reported: &mut BTreeSet<AccountId>,
    warnings: &mut Warnings,
) {
    let mut room: BTreeMap<PersonId, f64> = BTreeMap::new();
    for (idx, account) in plan.accounts.iter().enumerate() {
        if account.plan_type != PlanType::EmployerPlan {
            continue;
        }
        let Some(person) = plan.person(&account.owner) else {
            continue;
        };
        let entry = room.entry(account.owner.clone()).or_insert_with(|| {
            inputs.figures.annual_additions_limit(
                inputs.ctx.year - person.birth.year,
                inputs.ctx.year,
                inputs.ctx.prices,
            ) * inputs.prorate(&account.owner)
        });
        *entry -= employee[idx];
    }

    for (idx, account) in plan.accounts.iter().enumerate() {
        if matched[idx] <= 0.0 {
            continue;
        }
        let Some(available) = room.get_mut(&account.owner) else {
            continue;
        };
        let granted = matched[idx].min(available.max(0.0));
        *available -= granted;
        if granted < matched[idx] - 1e-6 && reported.insert(format!("415c:{}", account.id)) {
            warnings.push(SimWarning::AnnualAdditionsClamped {
                account: account.id.clone(),
                period: inputs.ctx.period,
                requested: matched[idx],
                allowed: granted,
            });
        }
        matched[idx] = granted;
    }
}
