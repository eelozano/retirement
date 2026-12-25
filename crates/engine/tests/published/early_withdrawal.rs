//! The 10% additional tax on early distributions, run through a simulated
//! year. There is no income tax (a 0% flat rate), so the only charge is the
//! additional tax and each draw solves on paper: gross less 10% of the
//! taxed part equals the spending.
//!
//! - IRS Publication 590-B (2025), "Early Distributions": a distribution from
//!   a traditional IRA before age 59½ carries a 10% additional tax on the
//!   part included in income; "Ordering Rules for Distributions": a Roth IRA
//!   pays out regular contributions before earnings.
//! - IRS Publication 575 (2025), "Tax on Early Distributions": separation
//!   from service in or after the year age 55 is reached, for qualified
//!   retirement plans (not IRAs), with the George example; a designated Roth
//!   account is a separate contract whose nonperiodic distributions are
//!   allocated pro rata between cost and earnings (the Ann Brown example).
//! - IRS Tax Topic 558: a governmental 457(b) plan's distributions aren't
//!   subject to the additional tax.
//!
//! Two conventions are the engine's own and not the publications': 59½ is
//! the month six after the 59th birthday, and a year's draw is spread evenly
//! through it, so a year straddling that month is split by months.

use engine::model::{
    Account, AccountKind, AllocationRef, Assumptions, CashFlowStream, FilingStatus, GrowthRule,
    PeriodLength, Person, Plan, PlanType, SimConfig, StateTaxProfile, StreamBoundary,
    StreamDirection, StreamKind, TaxFigures, YearMonth, SCHEMA_VERSION,
};
use engine::simulate;
use engine::strategies::{FixedReturns, FlatTax, ProportionalDrawdown};

use crate::assert_cents;

/// One person spending `spending` a year from January 2026, out of one
/// account with no return.
struct Case {
    birth: (i32, u8),
    retirement: (i32, u8),
    kind: AccountKind,
    plan_type: PlanType,
    balance: f64,
    basis: Option<f64>,
    rule_of_55: bool,
    spending: f64,
}

impl Case {
    /// Retired long ago, a $1,000,000 traditional account.
    fn pre_tax(birth: (i32, u8), plan_type: PlanType, spending: f64) -> Self {
        Case {
            birth,
            retirement: (2021, 1),
            kind: AccountKind::TraditionalPreTax,
            plan_type,
            balance: 1_000_000.0,
            basis: None,
            rule_of_55: false,
            spending,
        }
    }

    /// The first year's gross withdrawal and additional tax.
    fn first_year(&self) -> (f64, f64) {
        let plan = self.plan();
        let returns = FixedReturns::new(&plan.assumptions.strategy_returns);
        let projection = simulate(
            &plan,
            &TaxFigures::tax_year_2026(),
            &returns,
            &FlatTax { rate: 0.0 },
            &ProportionalDrawdown,
            0,
        );
        let year = &projection.snapshots[0];
        assert_cents(
            year.taxes,
            year.early_withdrawal_penalty,
            "nothing but the additional tax",
        );
        (year.withdrawals["acct"], year.early_withdrawal_penalty)
    }

    fn plan(&self) -> Plan {
        Plan {
            id: "early".to_string(),
            schema_version: SCHEMA_VERSION,
            name: "early".to_string(),
            sample: false,
            people: vec![Person {
                id: "p1".to_string(),
                name: "Early retiree".to_string(),
                birth: YearMonth::new(self.birth.0, self.birth.1),
                retirement: YearMonth::new(self.retirement.0, self.retirement.1),
                life_expectancy_age: 90,
            }],
            accounts: vec![Account {
                id: "acct".to_string(),
                owner: "p1".to_string(),
                kind: self.kind,
                name: "acct".to_string(),
                balance: self.balance,
                cost_basis: self.basis,
                allocation: AllocationRef::FixedRate(0.0),
                plan_type: self.plan_type,
                contributions: vec![],
                one_time_contributions: vec![],
                employer_match: None,
                rule_of_55: self.rule_of_55,
            }],
            streams: vec![CashFlowStream {
                id: "spending".to_string(),
                name: "Spending".to_string(),
                owner: None,
                direction: StreamDirection::Expense,
                annual_amount: self.spending,
                start: StreamBoundary::PlanStart,
                end: StreamBoundary::PlanEnd,
                growth: GrowthRule::None,
                survivor_percentage: None,
                kind: StreamKind::General,
            }],
            social_security: vec![],
            assumptions: Assumptions {
                inflation: 0.0,
                strategy_returns: Default::default(),
                filing_status: FilingStatus::Single,
                state_tax: StateTaxProfile::none(),
                plan_end_age: 90,
                sweep_surplus_from: None,
                survivor_expense_factor: 1.0,
                social_security_cola: 0.0,
                social_security_reduction: None,
                strategy_volatility: Default::default(),
                reinvest_into: None,
                drawdown: Default::default(),
                dividend_yield: 0.0,
            },
            sim_config: SimConfig {
                start: YearMonth::new(2026, 1),
                period: PeriodLength::Year,
                display_real_dollars: false,
            },
        }
    }
}

fn check(case: Case, gross: f64, additional_tax: f64, label: &str) {
    let (withdrawn, charged) = case.first_year();
    assert_cents(withdrawn, gross, &format!("{label}: gross"));
    assert_cents(charged, additional_tax, &format!("{label}: additional tax"));
}

/// 590-B, "Age 59½ Rule": 10% before 59½, nothing after. $45,000 of
/// spending:
///
/// - born January 1968, 59½ in July 2027: the whole of 2026 is early, so
///   0.90 × gross = 45,000 -> gross 50,000, additional tax 5,000
/// - born July 1966, 59½ in January 2026: gross 45,000, no tax
/// - born January 1967, 59½ in July 2026: half the year is early, so
///   0.95 × gross = 45,000 -> gross 47,368.42, tax 5% of it, 2,368.42
#[test]
fn ten_percent_applies_before_59_and_a_half() {
    let ira = |birth| Case::pre_tax(birth, PlanType::Ira, 45_000.0);
    check(ira((1968, 1)), 50_000.0, 5_000.0, "58 all year");
    check(ira((1966, 7)), 45_000.0, 0.0, "past 59½");
    check(ira((1967, 1)), 47_368.42, 2_368.42, "59½ in July");
}

/// 575, "Separation from service". Born June 1971, so 55 in 2026; each
/// election is made and the draw is in 2026.
///
/// - leaves in January 2026, the year of turning 55: excepted
/// - leaves in December 2025, the year of turning 54: not excepted
/// - George leaves at 49 (January 2021) and draws in the year they reach 55:
///   "didn't meet the requirements for the exception"
/// - the same January 2026 leaver with an IRA: the exception is for
///   qualified retirement plans only
#[test]
fn separation_in_or_after_the_year_of_turning_55_excepts_an_employer_plan() {
    let leaver = |retirement, plan_type| Case {
        retirement,
        rule_of_55: true,
        ..Case::pre_tax((1971, 6), plan_type, 45_000.0)
    };
    let plan = PlanType::EmployerPlan;
    check(leaver((2026, 1), plan), 45_000.0, 0.0, "year of 55");
    check(leaver((2025, 12), plan), 50_000.0, 5_000.0, "year before");
    check(leaver((2021, 1), plan), 50_000.0, 5_000.0, "George, at 49");
    check(leaver((2026, 1), PlanType::Ira), 50_000.0, 5_000.0, "IRA");
}

/// Topic 558: an eligible governmental 457(b) plan "isn't a qualified
/// retirement plan and any distribution from such plan isn't subject to the
/// 10% additional tax". At 45, with no election of any kind.
#[test]
fn a_457b_distribution_carries_no_additional_tax() {
    let case = Case::pre_tax((1981, 1), PlanType::Plan457b, 45_000.0);
    check(case, 45_000.0, 0.0, "457(b) at 45");
}

/// A Roth at 45 holding $100,000.
///
/// Roth IRA (590-B ordering): $30,000 of contributions come first, free.
/// Spending $48,000: gross 50,000 is 30,000 contributions and 20,000
/// earnings, tax 2,000, and 50,000 - 2,000 = 48,000.
///
/// Designated Roth account (575, pro rata, the Ann Brown figures): $10,000
/// of cost in $100,000, so a $50,000 distribution is $5,000 tax-free and
/// $45,000 included in income. Tax 4,500; spending 45,500.
#[test]
fn the_additional_tax_falls_on_a_roth_withdrawals_earnings() {
    let roth = |plan_type, basis, spending| Case {
        kind: AccountKind::Roth,
        balance: 100_000.0,
        basis: Some(basis),
        ..Case::pre_tax((1981, 1), plan_type, spending)
    };
    check(
        roth(PlanType::Ira, 30_000.0, 48_000.0),
        50_000.0,
        2_000.0,
        "Roth IRA",
    );
    check(
        roth(PlanType::EmployerPlan, 10_000.0, 45_500.0),
        50_000.0,
        4_500.0,
        "designated Roth account",
    );
}
