//! A death that comes before something was due: before the person's
//! retirement, which ends their pay and saving at the death (#234), and
//! before their pension's start, which a survivor's share waits for (#235).

use engine::model::{
    Account, AccountKind, AllocationRef, Assumptions, CashFlowStream, Contribution,
    ContributionRule, EmployerMatch, FilingStatus, GrowthRule, MatchDestination, MatchTier,
    OneTimeContribution, PeriodLength, Person, Plan, PlanType, SimConfig, StateTaxProfile,
    StreamBoundary, StreamDirection, StreamKind, TaxFigures, YearMonth, SCHEMA_VERSION,
};
use engine::{run_deterministic, PeriodSnapshot, Projection};

const START: YearMonth = YearMonth {
    year: 2026,
    month: 1,
};

/// The age Alex reaches in July 2032.
const DIES_IN_2032: u8 = 52;

fn alex() -> String {
    "alex".to_string()
}

fn at_alex_retirement() -> StreamBoundary {
    StreamBoundary::AtRetirement(alex())
}

fn person(id: &str, birth: YearMonth, retirement: YearMonth, life_expectancy_age: u8) -> Person {
    Person {
        id: id.to_string(),
        name: id.to_string(),
        birth,
        retirement,
        life_expectancy_age,
    }
}

fn stream(
    id: &str,
    owner: Option<&str>,
    direction: StreamDirection,
    annual_amount: f64,
    start: StreamBoundary,
    end: StreamBoundary,
) -> CashFlowStream {
    CashFlowStream {
        id: id.to_string(),
        name: id.to_string(),
        owner: owner.map(str::to_string),
        direction,
        annual_amount,
        start,
        end,
        growth: GrowthRule::None,
        survivor_percentage: None,
        kind: StreamKind::General,
    }
}

fn salary(owner: &str, amount: f64, end: StreamBoundary) -> CashFlowStream {
    stream(
        &format!("{owner}-salary"),
        Some(owner),
        StreamDirection::Income,
        amount,
        StreamBoundary::PlanStart,
        end,
    )
}

fn account(id: &str, kind: AccountKind, plan_type: PlanType) -> Account {
    Account {
        id: id.to_string(),
        owner: alex(),
        kind,
        name: id.to_string(),
        balance: 100_000.0,
        cost_basis: None,
        allocation: AllocationRef::FixedRate(0.0),
        plan_type,
        contributions: vec![],
        one_time_contributions: vec![],
        employer_match: None,
        rule_of_55: false,
    }
}

fn contribution(id: &str, rule: ContributionRule, end: StreamBoundary) -> Contribution {
    Contribution {
        id: id.to_string(),
        name: String::new(),
        rule,
        start: StreamBoundary::PlanStart,
        end,
    }
}

fn flat(amount: f64) -> ContributionRule {
    ContributionRule::FlatAmount {
        amount,
        growth: GrowthRule::None,
    }
}

/// Alex (born July 1980, retiring January 2040, `life_expectancy_age` as
/// given) and Jordan, who outlives them. No inflation and no returns, so
/// every figure is the typed one prorated.
///
/// Alex earns 120,000, defers 10% to a 401(k) matched at 3% of pay plus half
/// of the first 6% deferred, and moves 6,000 a year into a brokerage with no
/// end to it.
fn plan(life_expectancy_age: u8) -> Plan {
    let mut k401 = account(
        "401k",
        AccountKind::TraditionalPreTax,
        PlanType::EmployerPlan,
    );
    k401.contributions = vec![contribution(
        "deferral",
        ContributionRule::PercentOfSalary {
            percent: 0.10,
            step_up: None,
        },
        at_alex_retirement(),
    )];
    k401.employer_match = Some(EmployerMatch {
        nonelective_percent: 0.03,
        tiers: vec![MatchTier {
            employee_percent: 0.06,
            match_percent: 0.5,
        }],
        destination: MatchDestination::PreTax,
        deposit_into: None,
    });

    let mut brokerage = account("brokerage", AccountKind::Taxable, PlanType::None);
    brokerage.contributions = vec![contribution(
        "transfer",
        flat(6_000.0),
        StreamBoundary::PlanEnd,
    )];

    Plan {
        id: "early-death".to_string(),
        schema_version: SCHEMA_VERSION,
        name: "early-death".to_string(),
        sample: false,
        people: vec![
            person(
                "alex",
                YearMonth::new(1980, 7),
                YearMonth::new(2040, 1),
                life_expectancy_age,
            ),
            person(
                "jordan",
                YearMonth::new(1982, 1),
                YearMonth::new(2045, 1),
                90,
            ),
        ],
        accounts: vec![k401, brokerage],
        streams: vec![
            salary("alex", 120_000.0, at_alex_retirement()),
            salary(
                "jordan",
                80_000.0,
                StreamBoundary::AtRetirement("jordan".to_string()),
            ),
            stream(
                "retirement-spending",
                None,
                StreamDirection::Expense,
                40_000.0,
                at_alex_retirement(),
                StreamBoundary::PlanEnd,
            ),
        ],
        social_security: vec![],
        assumptions: Assumptions {
            inflation: 0.0,
            strategy_returns: Default::default(),
            filing_status: FilingStatus::MarriedFilingJointly,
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
            start: START,
            period: PeriodLength::Year,
            display_real_dollars: false,
        },
    }
}

fn project(plan: &Plan) -> Projection {
    assert!(plan.validate().is_empty(), "{:?}", plan.validate());
    run_deterministic(plan, &TaxFigures::tax_year_2026())
}

fn year(projection: &Projection, year: i32) -> &PeriodSnapshot {
    projection
        .snapshots
        .iter()
        .find(|s| s.period_start.year == year)
        .expect("a period for the year")
}

fn income(snapshot: &PeriodSnapshot, stream: &str) -> f64 {
    snapshot
        .income_by_stream
        .get(stream)
        .copied()
        .unwrap_or(0.0)
}

fn saved(snapshot: &PeriodSnapshot, account: &str) -> f64 {
    snapshot
        .contributions_by_account
        .get(account)
        .copied()
        .unwrap_or(0.0)
}

fn assert_money(actual: f64, expected: f64, what: &str) {
    assert!(
        (actual - expected).abs() < 1e-6,
        "{what}: {actual} != {expected}"
    );
}

/// (Alex's pay, 401(k) deferral, employer match, brokerage transfer)
fn assert_alex(projection: &Projection, in_year: i32, expected: (f64, f64, f64, f64)) {
    let s = year(projection, in_year);
    let (pay, deferral, matched, transfer) = expected;
    assert_money(income(s, "alex-salary"), pay, &format!("{in_year} pay"));
    assert_money(saved(s, "401k"), deferral, &format!("{in_year} deferral"));
    // Alex's plan holds the household's only match.
    assert_money(s.employer_match, matched, &format!("{in_year} match"));
    assert_money(
        saved(s, "brokerage"),
        transfer,
        &format!("{in_year} transfer"),
    );
}

/// A whole year, and the half year to a death in July.
const WHOLE_YEAR: (f64, f64, f64, f64) = (120_000.0, 12_000.0, 7_200.0, 6_000.0);
const HALF_YEAR: (f64, f64, f64, f64) = (60_000.0, 6_000.0, 3_600.0, 3_000.0);
const NOTHING: (f64, f64, f64, f64) = (0.0, 0.0, 0.0, 0.0);

#[test]
fn pay_contributions_and_match_stop_in_the_month_of_death() {
    let projection = project(&plan(DIES_IN_2032));

    assert_alex(&projection, 2031, WHOLE_YEAR);
    assert_alex(&projection, 2032, HALF_YEAR);
    for later in 2033..2041 {
        assert_alex(&projection, later, NOTHING);
    }
    // The survivor goes on working.
    assert_money(
        income(year(&projection, 2033), "jordan-salary"),
        80_000.0,
        "Jordan's pay",
    );
}

/// A percentage saved from the month of death onward is of nothing, and a
/// maximum or a flat figure is prorated the same way.
#[test]
fn every_kind_of_recurring_contribution_is_prorated_in_the_year_of_death() {
    let mut plan = plan(DIES_IN_2032);
    plan.accounts[0].contributions = vec![contribution(
        "max",
        ContributionRule::FederalMaximum,
        at_alex_retirement(),
    )];
    plan.accounts[0].employer_match = None;
    let projection = project(&plan);

    // No inflation, so every year's limit is the same.
    let limit = saved(year(&projection, 2031), "401k");
    assert!(limit > 0.0);
    assert_money(saved(year(&projection, 2032), "401k"), limit / 2.0, "2032");
    assert_money(saved(year(&projection, 2033), "401k"), 0.0, "2033");
}

/// The 415(c) cap on the employee's and employer's money together is bound
/// to the months worked, so it is halved too.
#[test]
fn the_annual_additions_cap_covers_only_the_months_alive() {
    let mut plan = plan(DIES_IN_2032);
    plan.accounts[0].employer_match = Some(EmployerMatch {
        nonelective_percent: 1.0,
        tiers: vec![],
        destination: MatchDestination::PreTax,
        deposit_into: None,
    });
    let projection = project(&plan);

    let together = |in_year| {
        let s = year(&projection, in_year);
        saved(s, "401k") + s.employer_match
    };
    assert!(together(2031) < 120_000.0, "the cap binds");
    assert_money(together(2032), together(2031) / 2.0, "2032");
}

/// Spending that starts when Alex retires still starts then, dead or not.
#[test]
fn spending_tied_to_the_retirement_still_starts_on_that_date() {
    let projection = project(&plan(DIES_IN_2032));

    assert_money(year(&projection, 2039).expenses, 0.0, "2039");
    assert_money(year(&projection, 2040).expenses, 40_000.0, "2040");
}

/// So does anyone else's pay that runs until that date.
#[test]
fn another_persons_pay_that_ends_at_the_retirement_is_not_cut_short() {
    let mut plan = plan(DIES_IN_2032);
    plan.streams[1].end = at_alex_retirement();
    let projection = project(&plan);

    assert_money(
        income(year(&projection, 2039), "jordan-salary"),
        80_000.0,
        "2039",
    );
    assert_money(
        income(year(&projection, 2040), "jordan-salary"),
        0.0,
        "2040",
    );
}

/// An end date someone typed is left alone, even one past the death. What is
/// saved out of that pay still stops with them: the year of the death is
/// figured on the pay up to it, not the whole year's.
#[test]
fn pay_with_its_own_end_date_runs_on_and_saves_nothing_after_the_death() {
    let mut plan = plan(DIES_IN_2032);
    plan.streams[0].end = StreamBoundary::Date(YearMonth::new(2035, 1));
    let projection = project(&plan);

    assert_alex(&projection, 2032, (120_000.0, 6_000.0, 3_600.0, 3_000.0));
    assert_alex(&projection, 2033, (120_000.0, 0.0, 0.0, 0.0));
}

#[test]
fn a_one_time_contribution_after_the_death_still_lands() {
    let mut plan = plan(DIES_IN_2032);
    plan.accounts[1].one_time_contributions = vec![OneTimeContribution {
        id: "sale".to_string(),
        name: "Sale".to_string(),
        amount: 250_000.0,
        growth: GrowthRule::None,
        date: at_alex_retirement(),
    }];
    let projection = project(&plan);

    assert_money(
        year(&projection, 2040).one_time_contributions,
        250_000.0,
        "2040",
    );
}

/// A death in or after the retirement month changes nothing: pay runs to
/// the retirement, and a contribution with no end runs on as it did.
#[test]
fn a_death_at_or_after_retirement_stops_nothing_new() {
    // Born July 1980, so 59 is July 2039 and 60 is July 2040; retiring in
    // the month of the 59th birthday is retiring in the month of death.
    let mut at_retirement = plan(59);
    at_retirement.people[0].retirement = YearMonth::new(2039, 7);
    let projection = project(&at_retirement);
    assert_alex(&projection, 2039, HALF_YEAR_PAY_WHOLE_TRANSFER);
    assert_alex(&projection, 2040, (0.0, 0.0, 0.0, 6_000.0));

    let projection = project(&plan(60));
    assert_alex(&projection, 2039, WHOLE_YEAR);
    assert_alex(&projection, 2041, (0.0, 0.0, 0.0, 6_000.0));
}

/// Retiring in July: half a year's pay, and the transfer, which has no end,
/// runs the whole year.
const HALF_YEAR_PAY_WHOLE_TRANSFER: (f64, f64, f64, f64) = (60_000.0, 6_000.0, 3_600.0, 6_000.0);

/// Alex's pension of 30,000 a year from age 55 — July 2035 — with a 10%
/// increase and half of it to a survivor.
fn pension_plan(life_expectancy_age: u8) -> Plan {
    let mut plan = plan(life_expectancy_age);
    let mut pension = stream(
        "pension",
        Some("alex"),
        StreamDirection::Income,
        30_000.0,
        StreamBoundary::AtAge(alex(), 55),
        StreamBoundary::PlanEnd,
    );
    pension.kind = StreamKind::Pension;
    pension.growth = GrowthRule::Fixed(0.10);
    pension.survivor_percentage = Some(0.5);
    plan.streams.push(pension);
    plan
}

fn survivor_share(projection: &Projection, in_year: i32) -> f64 {
    income(year(projection, in_year), "survivor-pension")
}

/// The check `years` of increases after the first one, as each calendar year
/// reads it.
fn check(years: i32) -> f64 {
    let since_first = (f64::from(years) - 0.5).max(0.0);
    30_000.0 * 1.1_f64.powf(since_first)
}

#[test]
fn a_survivor_waits_for_a_pension_that_had_not_started() {
    // Dies July 2032, three years before the first check was due.
    let projection = project(&pension_plan(DIES_IN_2032));

    for before in 2026..2035 {
        assert_money(survivor_share(&projection, before), 0.0, "before the start");
        assert_money(income(year(&projection, before), "pension"), 0.0, "owner");
    }
    // Half a year from July, then whole years, each with the increase the
    // pension has had since its own first payment.
    assert_money(
        survivor_share(&projection, 2035),
        0.5 * check(0) / 2.0,
        "2035",
    );
    assert_money(survivor_share(&projection, 2036), 0.5 * check(1), "2036");
    assert_money(survivor_share(&projection, 2040), 0.5 * check(5), "2040");
}

#[test]
fn a_death_in_the_month_the_pension_starts_pays_the_survivor_from_then() {
    // Dies July 2035.
    let projection = project(&pension_plan(55));

    assert_money(survivor_share(&projection, 2034), 0.0, "2034");
    assert_money(
        survivor_share(&projection, 2035),
        0.5 * check(0) / 2.0,
        "2035",
    );
    assert_money(income(year(&projection, 2035), "pension"), 0.0, "owner");
}

#[test]
fn a_pension_already_being_paid_passes_to_the_survivor_at_the_death() {
    // Dies July 2037, two years in.
    let projection = project(&pension_plan(57));

    assert_money(income(year(&projection, 2036), "pension"), check(1), "2036");
    assert_money(survivor_share(&projection, 2036), 0.0, "2036");
    assert_money(
        income(year(&projection, 2037), "pension"),
        check(2) / 2.0,
        "2037",
    );
    assert_money(
        survivor_share(&projection, 2037),
        0.5 * check(2) / 2.0,
        "2037",
    );
    assert_money(survivor_share(&projection, 2038), 0.5 * check(3), "2038");
}
