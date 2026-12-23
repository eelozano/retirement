//! How an employer's money into a workplace plan is taxed in the year it
//! goes in, run through a whole simulated year rather than the tax model
//! alone: the rule is about what reaches the tax model at all.
//!
//! - IRS Publication 525 (2025), Employee Compensation, "Retirement Plan
//!   Contributions": except for Roth contributions, an employer's
//!   contributions to a qualified plan aren't included in income when
//!   contributed. They were never part of pay, so they are no deduction
//!   from it either.
//! - IRS Notice 2024-2, Q&A L-2: a designated Roth matching or nonelective
//!   contribution is includible in gross income for the taxable year in
//!   which it is allocated to the employee's account.
//!
//! The expected figures are worked on paper in the test's comment.

use engine::model::{
    Account, AccountKind, AllocationRef, Assumptions, CashFlowStream, Contribution,
    ContributionRule, EmployerMatch, FilingStatus, GrowthRule, MatchDestination, PeriodLength,
    Person, Plan, PlanType, PriceLevel, SimConfig, StateTaxProfile, StreamBoundary,
    StreamDirection, StreamKind, TaxFigures, YearMonth, SCHEMA_VERSION,
};
use engine::simulate;
use engine::strategies::{BracketTax, FixedReturns, ProportionalDrawdown};

use crate::assert_cents;

fn account(id: &str, kind: AccountKind, amount: f64) -> Account {
    Account {
        id: id.to_string(),
        owner: "p1".to_string(),
        kind,
        name: id.to_string(),
        balance: 0.0,
        cost_basis: None,
        allocation: AllocationRef::FixedRate(0.0),
        plan_type: PlanType::EmployerPlan,
        contributions: vec![Contribution::until_retirement(
            "contribution",
            ContributionRule::FlatAmount {
                amount,
                growth: GrowthRule::None,
            },
            &"p1".to_string(),
        )],
        one_time_contributions: vec![],
        employer_match: None,
        rule_of_55: false,
    }
}

fn stream(id: &str, direction: StreamDirection, amount: f64) -> CashFlowStream {
    CashFlowStream {
        id: id.to_string(),
        name: id.to_string(),
        owner: (direction == StreamDirection::Income).then(|| "p1".to_string()),
        direction,
        annual_amount: amount,
        start: StreamBoundary::PlanStart,
        end: StreamBoundary::PlanEnd,
        growth: GrowthRule::None,
        survivor_percentage: None,
        kind: StreamKind::General,
    }
}

/// One unmarried 46-year-old in 2026: $100,000 of salary, $10,000 of their
/// own deferred pre-tax, and an employer that adds 5% of pay — $5,000 — as
/// `destination`, or nothing at all.
fn plan(destination: Option<MatchDestination>) -> Plan {
    let mut pretax = account("pretax", AccountKind::TraditionalPreTax, 10_000.0);
    pretax.employer_match = destination.map(|destination| EmployerMatch {
        nonelective_percent: 0.05,
        tiers: vec![],
        destination,
        deposit_into: None,
    });
    Plan {
        id: "employer".to_string(),
        schema_version: SCHEMA_VERSION,
        name: "employer".to_string(),
        sample: false,
        people: vec![Person {
            id: "p1".to_string(),
            name: "Saver".to_string(),
            birth: YearMonth::new(1980, 1),
            retirement: YearMonth::new(2045, 1),
            life_expectancy_age: 90,
        }],
        accounts: vec![pretax, account("roth", AccountKind::Roth, 0.0)],
        streams: vec![
            stream("salary", StreamDirection::Income, 100_000.0),
            stream("spending", StreamDirection::Expense, 40_000.0),
        ],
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

/// The first year's tax and MAGI.
fn first_year(destination: Option<MatchDestination>) -> (f64, f64) {
    let plan = plan(destination);
    assert!(plan.validate().is_empty(), "{:?}", plan.validate());
    let figures = TaxFigures::tax_year_2026();
    let tax = BracketTax::new(
        &figures,
        FilingStatus::Single,
        StateTaxProfile::none(),
        PriceLevel::Constant(0.0),
        2026,
        vec![1980],
    );
    let returns = FixedReturns::new(
        &plan.assumptions.strategy_returns,
        plan.sim_config.period.months(),
    );
    let projection = simulate(&plan, &figures, &returns, &tax, &ProportionalDrawdown, 0);
    let p0 = &projection.snapshots[0];
    (p0.taxes, p0.magi)
}

/// Standard deduction $16,100 (Rev. Proc. 2025-32 §4.14). Table 3: taxable
/// income over $50,400 and not over $105,700 owes $5,800 plus 22% of the
/// excess.
///
/// With no employer money, AGI is 100,000 - 10,000 = 90,000 and taxable
/// income 73,900: 5,800 + 22% x 23,500 = 5,800 + 5,170 = $10,970.
///
/// Pre-tax employer money is not included in income (Pub 525), so the $5,000
/// changes neither figure.
///
/// Roth employer money is included (Notice 2024-2 L-2): AGI 95,000, taxable
/// income 78,900, tax 5,800 + 22% x 28,500 = 5,800 + 6,270 = $12,070.
#[test]
fn employer_money_is_taxed_going_in_only_when_it_is_roth() {
    for (destination, tax, agi, label) in [
        (None, 10_970.0, 90_000.0, "no employer money"),
        (
            Some(MatchDestination::PreTax),
            10_970.0,
            90_000.0,
            "pre-tax",
        ),
        (Some(MatchDestination::Roth), 12_070.0, 95_000.0, "Roth"),
    ] {
        let (taxes, magi) = first_year(destination);
        assert_cents(taxes, tax, &format!("{label}: tax"));
        assert_cents(magi, agi, &format!("{label}: MAGI"));
    }
}
