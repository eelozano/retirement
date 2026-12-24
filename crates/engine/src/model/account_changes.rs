//! What a change to an account does to the scenario settings that depend on
//! it.
//!
//! An account's existence, type and owner are the household's, and every
//! scenario shares them. What goes into it, what the employer adds, where
//! leftover cash is invested and the order accounts are drawn in are each
//! scenario's own. So adding, removing, retyping or re-owning an account in
//! one scenario can leave settings in any of them that `validate` refuses, and
//! a refused scenario neither projects nor saves (#202, #227).
//!
//! [`settle_accounts`] is the one place that puts them right, for the scenario
//! on screen and for its siblings alike. It takes the plan with the accounts
//! as they are now, and compares them with the accounts as they were.
//!
//! **Only what the change touched.** A setting is looked at only if it belongs
//! to, or names, an account that was added, removed, retyped or re-owned. A
//! scenario that was already refused for some other reason stays exactly as it
//! was, and so does every scenario when no account changed.
//!
//! **A new setting that can name or depend on an account is added here.** The
//! destructures of `Account` and `Assumptions` below are exhaustive so that a
//! new field doesn't compile until someone has decided.

use std::collections::{BTreeMap, BTreeSet};

use super::validation::{deposit_problem, outlives_the_job, reinvest_problem, takes_outside_money};
use super::{
    Account, AccountId, AccountKind, Assumptions, Contribution, ContributionRule, DrawdownPolicy,
    Household, PersonId, Plan, PlanType, StackSource, StreamBoundary,
};

/// The parts of an account that other settings depend on, and its name for the
/// messages, which outlive it.
#[derive(Clone, Debug)]
struct Facts {
    owner: PersonId,
    kind: AccountKind,
    plan_type: PlanType,
    name: String,
}

/// A household's accounts as they were before a change.
#[derive(Clone, Debug, Default)]
pub struct AccountsBefore(BTreeMap<AccountId, Facts>);

impl From<&Household> for AccountsBefore {
    fn from(household: &Household) -> Self {
        let facts = household.accounts.iter().map(|a| {
            let facts = Facts {
                owner: a.owner.clone(),
                kind: a.kind,
                plan_type: a.plan_type,
                name: a.name.clone(),
            };
            (a.id.clone(), facts)
        });
        AccountsBefore(facts.collect())
    }
}

impl From<&Plan> for AccountsBefore {
    fn from(plan: &Plan) -> Self {
        let facts = plan.accounts.iter().map(|a| {
            let facts = Facts {
                owner: a.owner.clone(),
                kind: a.kind,
                plan_type: a.plan_type,
                name: a.name.clone(),
            };
            (a.id.clone(), facts)
        });
        AccountsBefore(facts.collect())
    }
}

impl AccountsBefore {
    /// The accounts that were added, removed, retyped or re-owned since.
    fn changed(&self, plan: &Plan) -> BTreeSet<AccountId> {
        let removed = self
            .0
            .keys()
            .filter(|id| !plan.accounts.iter().any(|a| a.id == **id))
            .cloned();
        let others = plan
            .accounts
            .iter()
            .filter(|a| {
                self.0.get(&a.id).is_none_or(|was| {
                    was.owner != a.owner || was.kind != a.kind || was.plan_type != a.plan_type
                })
            })
            .map(|a| a.id.clone());
        removed.chain(others).collect()
    }
}

/// What [`settle_accounts`] did to one scenario, in words for the user. The
/// words don't name the scenario, so the same change to several can be told
/// once.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Settled {
    pub changed: Vec<String>,
    /// What still keeps the scenario from projecting, and is the user's to
    /// decide: money they typed in is never deleted for them.
    pub left: Vec<String>,
}

impl Settled {
    fn change(&mut self, what: String) {
        if !self.changed.contains(&what) {
            self.changed.push(what);
        }
    }
}

/// Brings one scenario's settings into line with its household's accounts,
/// after some of them changed. `before` is the accounts as they were; `plan`
/// has them as they are now.
///
/// Does nothing at all when no account was added, removed, retyped or
/// re-owned, and running it twice does no more than running it once.
pub fn settle_accounts(plan: &mut Plan, before: &AccountsBefore) -> Settled {
    let mut settled = Settled::default();
    let changed = before.changed(plan);
    if changed.is_empty() {
        return settled;
    }
    for i in 0..plan.accounts.len() {
        let mut account = plan.accounts[i].clone();
        settle_account(plan, &mut account, before, &changed, &mut settled);
        plan.accounts[i] = account;
    }
    settle_assumptions(plan, before, &changed, &mut settled);
    settled
}

/// `account` is a copy of the one in `plan`, to be put back over it.
fn settle_account(
    plan: &Plan,
    account: &mut Account,
    before: &AccountsBefore,
    changed: &BTreeSet<AccountId>,
    settled: &mut Settled,
) {
    // Exhaustive on purpose; see the top of this file.
    let Account {
        // What changes.
        id: _,
        owner: _,
        kind: _,
        plan_type: _,
        // Facts that no other account's change touches.
        name: _,
        balance: _,
        cost_basis: _,
        allocation: _,
        // Dealt with below.
        contributions: _,
        one_time_contributions: _,
        employer_match: _,
        rule_of_55: _,
    } = account;
    let name = format!("\"{}\"", account.name);

    if changed.contains(&account.id) {
        let mut contributions = std::mem::take(&mut account.contributions);
        let was = before.0.get(&account.id);
        for entry in &mut contributions {
            settle_contribution(plan, account, was, entry, settled);
        }
        account.contributions = contributions;

        if account.plan_type != PlanType::EmployerPlan {
            if account.employer_match.take().is_some() {
                settled.change(format!(
                    "{name} no longer has employer contributions, because this type of account \
                     can't have them here"
                ));
            }
            if std::mem::take(&mut account.rule_of_55) {
                settled.change(format!(
                    "{name} no longer uses the Rule of 55, because this type of account can't \
                     use it here"
                ));
            }
        }
        if !takes_outside_money(account) {
            for entry in &account.one_time_contributions {
                let what = match entry.name.trim() {
                    "" => "A one-time contribution".to_string(),
                    name => format!("\"{name}\""),
                };
                settled.left.push(format!(
                    "{what} can't go into {name} any more, and has to be removed there under \
                     Inputs → Accounts"
                ));
            }
        }
    }

    // Either end may have changed: the account the match is on, or the one it
    // names.
    let source = account.clone();
    if let Some(employer) = &mut account.employer_match {
        let touched = changed.contains(&source.id)
            || employer
                .deposit_into
                .as_ref()
                .is_some_and(|id| changed.contains(id));
        if touched && deposit_problem(plan, &source, employer).is_some() {
            employer.deposit_into = None;
            settled.change(format!(
                "Employer contributions from {name} are paid into the automatic account again"
            ));
        }
    }
}

/// One recurring contribution to `account`, which has changed since it was
/// `was`, or is new.
fn settle_contribution(
    plan: &Plan,
    account: &Account,
    was: Option<&Facts>,
    entry: &mut Contribution,
    settled: &mut Settled,
) {
    let name = format!("\"{}\"", account.name);
    let person = |id: &PersonId| {
        plan.person(id)
            .map_or("the owner", |p| p.name.as_str())
            .to_string()
    };

    // "Until the owner retires" means this account's owner, so it goes along
    // when the account changes hands.
    if let Some(was) = was.filter(|was| was.owner != account.owner) {
        for edge in [&mut entry.start, &mut entry.end] {
            if *edge == StreamBoundary::AtRetirement(was.owner.clone()) {
                *edge = StreamBoundary::AtRetirement(account.owner.clone());
                settled.change(format!(
                    "Contributions to {name} follow {}'s retirement instead of {}'s",
                    person(&account.owner),
                    person(&was.owner),
                ));
            }
        }
    }
    if outlives_the_job(plan, account, &entry.end) {
        entry.end = StreamBoundary::AtRetirement(account.owner.clone());
        settled.change(format!(
            "Contributions to {name} end when {} retires, because it is an employer plan",
            person(&account.owner)
        ));
    }
    if account.plan_type == PlanType::None && entry.rule == ContributionRule::FederalMaximum {
        entry.rule = ContributionRule::default();
        settled.change(format!(
            "Contributions to {name} are $0, because it has no federal maximum to contribute"
        ));
    }
}

fn settle_assumptions(
    plan: &mut Plan,
    before: &AccountsBefore,
    changed: &BTreeSet<AccountId>,
    settled: &mut Settled,
) {
    // Exhaustive on purpose; see the top of this file.
    let Assumptions {
        reinvest_into,
        drawdown,
        // None of these names an account.
        inflation: _,
        strategy_returns: _,
        strategy_volatility: _,
        filing_status: _,
        state_tax: _,
        plan_end_age: _,
        sweep_surplus_from: _,
        survivor_expense_factor: _,
        social_security_cola: _,
        social_security_reduction: _,
        dividend_yield: _,
    } = &mut plan.assumptions;

    // A list left empty stays, and so does its phase: a phase with nothing
    // listed draws every account in the default order, which is what followed
    // the removed account anyway, and its start date is the user's.
    if let DrawdownPolicy::Phased(phases) = drawdown {
        for phase in phases {
            phase.stack.retain(|entry| {
                let StackSource::Account(id) = &entry.source else {
                    return true;
                };
                let removed = changed.contains(id) && !plan.accounts.iter().any(|a| a.id == *id);
                if removed {
                    let name = before.0.get(id).map_or("", |was| was.name.as_str());
                    settled.change(format!("\"{name}\" is out of the withdrawal order"));
                }
                !removed
            });
        }
    }

    let touched = reinvest_into
        .as_ref()
        .is_some_and(|id| changed.contains(id));
    if touched && reinvest_problem(plan).is_some() {
        plan.assumptions.reinvest_into = None;
        settled.change("Leftover cash is invested in the default account again".to_string());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{
        AccountKind, DrawdownPhase, EmployerMatch, GrowthRule, MatchDestination,
        OneTimeContribution, PhaseRule, PhaseStart, StackEntry, YearMonth,
    };
    use crate::presets::seed_plan;

    fn account<'a>(plan: &'a mut Plan, id: &str) -> &'a mut Account {
        plan.accounts.iter_mut().find(|a| a.id == id).unwrap()
    }

    /// `plan` after `change`, settled, and what was said.
    fn settle(plan: &Plan, change: impl FnOnce(&mut Plan)) -> (Plan, Settled) {
        let mut edited = plan.clone();
        change(&mut edited);
        let settled = settle_accounts(&mut edited, &AccountsBefore::from(plan));
        (edited, settled)
    }

    fn json(plan: &Plan) -> serde_json::Value {
        serde_json::to_value(plan).unwrap()
    }

    /// A plan refused in every way this file knows how to repair, none of them
    /// by an account changing now.
    fn already_broken() -> Plan {
        let mut plan = seed_plan();
        plan.assumptions.reinvest_into = Some("gone".to_string());
        plan.assumptions.drawdown = DrawdownPolicy::Phased(vec![phase(&["gone"])]);
        account(&mut plan, "alex-401k").contributions[0].end = StreamBoundary::PlanEnd;
        account(&mut plan, "jordan-roth").employer_match = Some(EmployerMatch {
            nonelective_percent: 0.05,
            tiers: vec![],
            destination: MatchDestination::PreTax,
            deposit_into: Some("gone".to_string()),
        });
        assert!(plan.validate().len() >= 5, "{:?}", plan.validate());
        plan
    }

    fn phase(accounts: &[&str]) -> DrawdownPhase {
        DrawdownPhase {
            id: "first".to_string(),
            name: "First".to_string(),
            start: PhaseStart::Boundary(StreamBoundary::PlanStart),
            rule: PhaseRule::Stack,
            stack: accounts
                .iter()
                .map(|id| StackEntry {
                    source: StackSource::Account(id.to_string()),
                    floor: 0.0,
                })
                .collect(),
        }
    }

    #[test]
    fn an_edit_that_changes_no_account_changes_nothing_else() {
        let plan = already_broken();
        let (after, settled) = settle(&plan, |p| {
            account(p, "alex-401k").balance += 1.0;
            account(p, "alex-401k").name = "Renamed".to_string();
            p.accounts.reverse();
        });
        assert_eq!(settled, Settled::default());
        let mut expected = plan.clone();
        account(&mut expected, "alex-401k").balance += 1.0;
        account(&mut expected, "alex-401k").name = "Renamed".to_string();
        expected.accounts.reverse();
        assert_eq!(json(&after), json(&expected));
    }

    #[test]
    fn what_another_account_changing_did_not_touch_stays_as_it_was() {
        let plan = already_broken();
        let retype = |p: &mut Plan| account(p, "taxable-brokerage").kind = AccountKind::Savings;
        let (after, settled) = settle(&plan, retype);
        assert_eq!(settled, Settled::default());
        let mut expected = plan.clone();
        retype(&mut expected);
        assert_eq!(json(&after), json(&expected));
    }

    #[test]
    fn settling_twice_does_no_more_than_once() {
        let plan = seed_plan();
        let (once, settled) = settle(&plan, |p| {
            account(p, "alex-401k").plan_type = PlanType::Ira;
            account(p, "jordan-roth").owner = "alex".to_string();
        });
        assert_ne!(settled, Settled::default());
        let mut twice = once.clone();
        settle_accounts(&mut twice, &AccountsBefore::from(&plan));
        assert_eq!(json(&twice), json(&once));
    }

    /// Each way a contribution can outrun a retirement, on an account that
    /// becomes an employer plan. An end on or before it is the user's.
    #[test]
    fn contributions_end_at_the_retirement_they_would_outrun() {
        let mut plan = seed_plan();
        let retires = plan.person("alex").unwrap().retirement;
        account(&mut plan, "alex-401k").plan_type = PlanType::Ira;
        account(&mut plan, "alex-401k").employer_match = None;
        let at_retirement = StreamBoundary::AtRetirement("alex".to_string());
        for (end, expected) in [
            (StreamBoundary::PlanEnd, at_retirement.clone()),
            (
                StreamBoundary::AtDeath("alex".to_string()),
                at_retirement.clone(),
            ),
            (
                StreamBoundary::Date(retires.add_months(1)),
                at_retirement.clone(),
            ),
            (StreamBoundary::Date(retires), StreamBoundary::Date(retires)),
            (
                StreamBoundary::Date(YearMonth::new(2027, 1)),
                StreamBoundary::Date(YearMonth::new(2027, 1)),
            ),
        ] {
            account(&mut plan, "alex-401k").contributions[0].end = end.clone();
            let (mut after, settled) = settle(&plan, |p| {
                account(p, "alex-401k").plan_type = PlanType::EmployerPlan;
            });
            assert_eq!(
                account(&mut after, "alex-401k").contributions[0].end,
                expected
            );
            assert_eq!(settled.changed.is_empty(), end == expected, "{settled:?}");
            assert_eq!(after.validate(), vec![]);
        }
    }

    #[test]
    fn both_ends_of_a_contribution_follow_the_new_owner_and_nobody_else() {
        let mut plan = seed_plan();
        let entry = &mut account(&mut plan, "jordan-roth").contributions[0];
        entry.start = StreamBoundary::AtRetirement("jordan".to_string());
        entry.end = StreamBoundary::AtDeath("jordan".to_string());
        let (mut after, settled) = settle(&plan, |p| {
            account(p, "jordan-roth").owner = "alex".to_string();
        });
        let entry = &account(&mut after, "jordan-roth").contributions[0];
        assert_eq!(
            entry.start,
            StreamBoundary::AtRetirement("alex".to_string())
        );
        assert_eq!(entry.end, StreamBoundary::AtDeath("jordan".to_string()));
        assert_eq!(
            settled.changed,
            ["Contributions to \"Jordan Roth IRA\" follow Alex's retirement instead of Jordan's"]
        );
    }

    /// A sale at someone's retirement doesn't move because the account it goes
    /// into did.
    #[test]
    fn a_one_time_contribution_keeps_its_date_when_the_account_changes_hands() {
        let mut plan = seed_plan();
        let sale = OneTimeContribution {
            id: "house-sale".to_string(),
            name: "House sale".to_string(),
            amount: 350_000.0,
            growth: GrowthRule::Inflation,
            date: StreamBoundary::AtRetirement("alex".to_string()),
        };
        let brokerage = account(&mut plan, "taxable-brokerage");
        brokerage.owner = "alex".to_string();
        brokerage.one_time_contributions = vec![sale.clone()];
        let (mut after, settled) = settle(&plan, |p| {
            account(p, "taxable-brokerage").owner = "jordan".to_string();
        });
        let brokerage = account(&mut after, "taxable-brokerage");
        assert_eq!(brokerage.one_time_contributions, vec![sale]);
        assert_eq!(settled.left, Vec::<String>::new());
    }

    #[test]
    fn a_withdrawal_list_that_empties_keeps_its_phase() {
        let mut plan = seed_plan();
        plan.assumptions.drawdown = DrawdownPolicy::Phased(vec![phase(&["jordan-roth"])]);
        let (after, settled) = settle(&plan, |p| p.accounts.retain(|a| a.id != "jordan-roth"));
        assert_eq!(
            after.assumptions.drawdown,
            DrawdownPolicy::Phased(vec![phase(&[])])
        );
        assert_eq!(
            settled.changed,
            ["\"Jordan Roth IRA\" is out of the withdrawal order"]
        );
        assert_eq!(after.validate(), vec![]);
    }

    #[test]
    fn the_rule_of_55_goes_with_the_employer_plan() {
        let mut plan = seed_plan();
        account(&mut plan, "alex-401k").rule_of_55 = true;
        let (mut after, _) = settle(&plan, |p| {
            account(p, "alex-401k").plan_type = PlanType::Ira;
        });
        assert!(!account(&mut after, "alex-401k").rule_of_55);
    }

    /// A 457(b) or a SEP-IRA is an employer's plan in life, so the words don't
    /// say it isn't one.
    #[test]
    fn what_goes_with_a_401k_is_said_of_the_type_here() {
        let mut plan = seed_plan();
        let source = account(&mut plan, "alex-401k");
        source.rule_of_55 = true;
        source.employer_match = Some(EmployerMatch {
            nonelective_percent: 0.03,
            tiers: vec![],
            destination: MatchDestination::PreTax,
            deposit_into: None,
        });
        let (_, said) = settle(&plan, |p| {
            account(p, "alex-401k").plan_type = PlanType::Plan457b;
        });
        assert_eq!(
            said.changed,
            [
                "\"Alex 401(k)\" no longer has employer contributions, because this type of \
                 account can't have them here",
                "\"Alex 401(k)\" no longer uses the Rule of 55, because this type of account \
                 can't use it here",
            ]
        );
    }
}
