//! Two things `docs/ARCHITECTURE.md` promises about splitting a run into a
//! planned part and a path (#230). Comparing Monte Carlo with single
//! projections can't check them, because both plan with the same code, so
//! they are pinned here against one small plan.

use engine::model::{
    Account, AccountKind, AllocationRef, Assumptions, CashFlowStream, Contribution,
    ContributionRule, DrawdownPhase, DrawdownPolicy, FilingStatus, GrowthRule, OneTimeContribution,
    PeriodLength, Person, PhaseRule, PhaseStart, Plan, PlanType, SimConfig, StackEntry,
    StackSource, StateTaxProfile, StreamBoundary, StreamDirection, StreamKind, TaxFigures,
    YearMonth, SCHEMA_VERSION,
};
use engine::{run_deterministic, Projection, SimWarning};

const BALANCE: f64 = 10_000.1;
const RECURRING: f64 = 1_000.2;
const FIRST_LUMP: f64 = 25_000.3;
const SECOND_LUMP: f64 = 0.7;

fn account(id: &str, kind: AccountKind, plan_type: PlanType, balance: f64) -> Account {
    Account {
        id: id.to_string(),
        owner: "pat".to_string(),
        kind,
        name: id.to_string(),
        balance,
        cost_basis: None,
        // No return, so a balance is exactly what was put into it.
        allocation: AllocationRef::FixedRate(0.0),
        plan_type,
        contributions: vec![],
        one_time_contributions: vec![],
        employer_match: None,
        rule_of_55: false,
    }
}

fn flat(id: &str, amount: f64, from: StreamBoundary) -> Contribution {
    Contribution {
        id: id.to_string(),
        name: String::new(),
        rule: ContributionRule::FlatAmount {
            amount,
            growth: GrowthRule::None,
        },
        start: from,
        end: StreamBoundary::AtRetirement("pat".to_string()),
    }
}

fn lump(id: &str, amount: f64) -> OneTimeContribution {
    OneTimeContribution {
        id: id.to_string(),
        name: id.to_string(),
        amount,
        growth: GrowthRule::None,
        date: StreamBoundary::Date(YearMonth::new(2026, 6)),
    }
}

/// One person of 46 who spends more than they have, so the first year draws
/// on the pre-tax account early. Their Roth contribution is over the limit
/// from the first year, their 401(k) contribution from the third.
fn plan() -> Plan {
    let mut brokerage = account("brokerage", AccountKind::Taxable, PlanType::None, BALANCE);
    brokerage.contributions = vec![flat("monthly", RECURRING, StreamBoundary::PlanStart)];
    brokerage.one_time_contributions = vec![lump("first", FIRST_LUMP), lump("second", SECOND_LUMP)];

    let mut roth = account("roth", AccountKind::Roth, PlanType::Ira, 0.0);
    roth.contributions = vec![flat("roth-in", 100_000.0, StreamBoundary::PlanStart)];

    let mut k401 = account(
        "401k",
        AccountKind::TraditionalPreTax,
        PlanType::EmployerPlan,
        900_000.0,
    );
    k401.contributions = vec![flat(
        "401k-in",
        100_000.0,
        StreamBoundary::Date(YearMonth::new(2028, 1)),
    )];

    Plan {
        id: "planned-run".to_string(),
        schema_version: SCHEMA_VERSION,
        name: "planned-run".to_string(),
        sample: false,
        people: vec![Person {
            id: "pat".to_string(),
            name: "Pat".to_string(),
            birth: YearMonth::new(1980, 1),
            retirement: YearMonth::new(2045, 1),
            life_expectancy_age: 50,
        }],
        accounts: vec![brokerage, roth, k401],
        streams: vec![CashFlowStream {
            id: "spending".to_string(),
            name: "Spending".to_string(),
            owner: None,
            direction: StreamDirection::Expense,
            annual_amount: 60_000.0,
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
            plan_end_age: 50,
            sweep_surplus_from: None,
            survivor_expense_factor: 1.0,
            social_security_cola: 0.0,
            social_security_reduction: None,
            strategy_volatility: Default::default(),
            reinvest_into: None,
            // Draws come from the 401(k) alone, so nothing but deposits
            // touches the brokerage.
            drawdown: DrawdownPolicy::Phased(vec![DrawdownPhase {
                id: "all".to_string(),
                name: "All".to_string(),
                start: PhaseStart::Boundary(StreamBoundary::PlanStart),
                rule: PhaseRule::Stack,
                stack: vec![StackEntry {
                    source: StackSource::Account("401k".to_string()),
                    floor: 0.0,
                }],
            }]),
            dividend_yield: 0.0,
        },
        sim_config: SimConfig {
            start: YearMonth::new(2026, 1),
            period: PeriodLength::Year,
            display_real_dollars: false,
        },
    }
}

fn projection() -> Projection {
    let plan = plan();
    assert!(plan.validate().is_empty(), "{:?}", plan.validate());
    run_deterministic(&plan, &TaxFigures::tax_year_2026())
}

/// Deposits are added to a balance one at a time, in the order they land:
/// recurring, then each lump sum. Their sum would round differently.
#[test]
fn deposits_are_added_to_a_balance_one_at_a_time() {
    let in_turn = ((BALANCE + RECURRING) + FIRST_LUMP) + SECOND_LUMP;
    // The amounts are chosen so that summing any of them first shows.
    assert_ne!(in_turn, BALANCE + (RECURRING + FIRST_LUMP + SECOND_LUMP));
    assert_ne!(in_turn, (BALANCE + RECURRING) + (FIRST_LUMP + SECOND_LUMP));

    assert_eq!(projection().snapshots[0].balances["brokerage"], in_turn);
}

/// A warning raised while planning a year is reported in that year's place
/// among the warnings a path raises: after earlier years', before its own
/// year's.
#[test]
fn planned_warnings_keep_their_place_among_a_paths_own() {
    let projection = projection();
    let order: Vec<(&str, usize)> = projection
        .warnings
        .iter()
        .map(|warning| match warning {
            SimWarning::ContributionClamped {
                account, period, ..
            } => (account.as_str(), *period),
            SimWarning::EarlyWithdrawalPenalty { period } => ("penalty", *period),
            other => panic!("unexpected warning: {other:?}"),
        })
        .collect();

    assert_eq!(order, [("roth", 0), ("penalty", 0), ("401k", 2)]);
}
