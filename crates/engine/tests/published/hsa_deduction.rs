//! How a household's own HSA contributions are deducted, run through a whole
//! simulated year: the question is what reaches the tax model, and in what
//! order, when little or none of the year's money is pay.
//!
//! - IRS Publication 969 (2025), "What are the benefits of an HSA?" and
//!   "Qualifying for an HSA Contribution": an eligible individual may deduct
//!   what they put in, itemizing or not. No earned income is asked for, and
//!   no income limit or carryover to another year is given. IRC 62(a)(19)
//!   makes it an adjustment to income, so it comes off *all* gross income.
//! - IRS Rev. Proc. 2025-19 §2.01(1): the 2026 self-only limit is $4,400;
//!   IRC 223(b)(3) adds $1,000 from age 55. $5,400 together.
//! - IRS Rev. Proc. 2025-32 §4.01 Table 3 and §4.14: the 2026 Single
//!   schedule, the $16,100 standard deduction and the $2,050 addition at 65.
//! - IRS Publication 915, Worksheet 1: Schedule 1's adjustments, the HSA
//!   deduction among them, are subtracted from other income *plus half the
//!   benefit*; nothing is taxable once they reach that total.
//! - Instructions for Form 8962, line 3: household income below zero is
//!   entered as zero.
//! - Instructions for Form 5329, Part I: the 10% additional tax is on the
//!   distribution includible in income, before any adjustment.
//!
//! Every expected figure is worked on paper in its test's comment.

use engine::model::{
    Account, AccountKind, AllocationRef, Assumptions, CashFlowStream, Contribution,
    ContributionRule, DrawdownPhase, DrawdownPolicy, FilingStatus, GrowthRule, PeriodLength,
    Person, PhaseRule, PhaseStart, Plan, PlanType, PriceLevel, SimConfig, SocialSecurityBenefit,
    StackEntry, StackSource, StateTaxProfile, StreamBoundary, StreamDirection, StreamKind,
    TaxBracket, TaxFigures, YearMonth, SCHEMA_VERSION,
};
use engine::strategies::{BracketTax, IncomeBreakdown, TaxModel};
use engine::{run_deterministic, PeriodSnapshot, Projection};

use crate::assert_cents;

/// The 2026 self-only limit with the age-55 catch-up.
const HSA_MAXIMUM: f64 = 5_400.0;

fn person(id: &str, birth_year: i32) -> Person {
    Person {
        id: id.to_string(),
        name: id.to_string(),
        birth: YearMonth::new(birth_year, 1),
        retirement: YearMonth::new(2025, 1),
        life_expectancy_age: 90,
    }
}

fn account(id: &str, kind: AccountKind, balance: f64, basis: Option<f64>) -> Account {
    Account {
        id: id.to_string(),
        owner: "p1".to_string(),
        kind,
        name: id.to_string(),
        balance,
        cost_basis: basis,
        allocation: AllocationRef::FixedRate(0.0),
        plan_type: match kind {
            AccountKind::TraditionalPreTax => PlanType::Ira,
            AccountKind::Roth => PlanType::Ira,
            AccountKind::Hsa => PlanType::Hsa,
            AccountKind::Taxable | AccountKind::Savings => PlanType::None,
        },
        contributions: vec![],
        one_time_contributions: vec![],
        employer_match: None,
        rule_of_55: false,
    }
}

/// An HSA put to the federal maximum every year, retired or not.
fn hsa() -> Account {
    let mut hsa = account("hsa", AccountKind::Hsa, 0.0, None);
    hsa.contributions = vec![Contribution {
        id: "hsa-max".to_string(),
        name: String::new(),
        rule: ContributionRule::FederalMaximum,
        start: StreamBoundary::PlanStart,
        end: StreamBoundary::PlanEnd,
    }];
    hsa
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

fn phase(rule: PhaseRule, stack: &[&str]) -> DrawdownPolicy {
    DrawdownPolicy::Phased(vec![DrawdownPhase {
        id: "only".to_string(),
        name: "Only".to_string(),
        start: PhaseStart::Boundary(StreamBoundary::PlanStart),
        rule,
        stack: stack
            .iter()
            .map(|id| StackEntry {
                source: StackSource::Account(id.to_string()),
                floor: 0.0,
            })
            .collect(),
    }])
}

/// One retired, unmarried person, 62 in 2026, spending `spending` and paying
/// the maximum into an HSA, everything else coming from `accounts` in the
/// order listed. No state tax, no inflation, no returns.
fn retiree(spending: f64, accounts: Vec<Account>) -> Plan {
    let order: Vec<String> = accounts.iter().map(|a| a.id.clone()).collect();
    let order: Vec<&str> = order.iter().map(String::as_str).collect();
    let mut accounts = accounts;
    accounts.push(hsa());
    Plan {
        id: "hsa".to_string(),
        schema_version: SCHEMA_VERSION,
        name: "hsa".to_string(),
        sample: false,
        people: vec![person("p1", 1964)],
        accounts,
        streams: vec![stream("spending", StreamDirection::Expense, spending)],
        social_security: vec![],
        assumptions: Assumptions {
            inflation: 0.0,
            strategy_returns: Default::default(),
            strategy_volatility: Default::default(),
            filing_status: FilingStatus::Single,
            state_tax: StateTaxProfile::none(),
            plan_end_age: 90,
            sweep_surplus_from: None,
            survivor_expense_factor: 1.0,
            social_security_cola: 0.0,
            social_security_reduction: None,
            reinvest_into: None,
            drawdown: phase(PhaseRule::Stack, &order),
            dividend_yield: 0.0,
        },
        sim_config: SimConfig {
            start: YearMonth::new(2026, 1),
            period: PeriodLength::Year,
            display_real_dollars: false,
        },
    }
}

fn pretax(balance: f64) -> Account {
    account("ira", AccountKind::TraditionalPreTax, balance, None)
}

/// The plan's years. With no inflation, every one is on the 2026 figures.
#[track_caller]
fn project(plan: &Plan) -> Projection {
    assert!(plan.validate().is_empty(), "{:?}", plan.validate());
    run_deterministic(plan, &TaxFigures::tax_year_2026())
}

/// The plan's first year, having paid the maximum into the HSA.
#[track_caller]
fn first_year(plan: &Plan) -> PeriodSnapshot {
    let year = project(plan).snapshots[0].clone();
    assert_cents(
        year.contributions_by_account["hsa"],
        HSA_MAXIMUM,
        "into the HSA",
    );
    year
}

/// #233's example. $80,000 of spending and $5,400 into the HSA, all of it
/// drawn from a traditional IRA by someone with no other income.
///
/// The withdrawal W has to leave 85,400 after tax. AGI is W - 5,400 and
/// taxable income 5,400 + 16,100 = 21,500 less than W, in Table 3's
/// "over $50,400 but not over $105,700" row:
///   tax = 5,800 + 22% x (W - 21,500 - 50,400) = 22% x W - 10,018
///   W - tax = 85,400 -> 78% x W = 75,382 -> W = 96,643.59
///   tax = $11,243.59, MAGI = 96,643.59 - 5,400 = $91,243.59
/// With no deduction, as before #233: 78% x W = 76,570, W = 98,166.67, tax
/// $12,766.67 and MAGI $98,166.67.
#[test]
fn a_retiree_living_on_withdrawals_deducts_their_hsa_contribution() {
    let year = first_year(&retiree(80_000.0, vec![pretax(1_000_000.0)]));
    assert_cents(year.withdrawals["ira"], 96_643.59, "withdrawal");
    assert_cents(year.taxes, 11_243.59, "federal tax");
    assert_cents(year.magi, 91_243.59, "MAGI");
}

/// Nothing to deduct from: 2026 is lived on savings, which are no income at
/// all. The household owes nothing, its MAGI is zero rather than -5,400, and
/// the unused deduction is gone. 2027 is lived on the IRA and gets only its
/// own $5,400.
///
/// Savings of 45,400 cover 40,000 of spending and the HSA in 2026 exactly.
/// 2027's withdrawal W leaves 45,400 after tax, in Table 3's "over $12,400
/// but not over $50,400" row:
///   tax = 1,240 + 12% x (W - 21,500 - 12,400) = 12% x W - 2,828
///   88% x W = 42,572 -> W = 48,377.27
///   tax = $2,977.27, MAGI = $42,977.27
#[test]
fn a_deduction_with_no_income_to_come_off_is_lost_not_carried() {
    let savings = account("savings", AccountKind::Savings, 45_400.0, None);
    let years = project(&retiree(40_000.0, vec![savings, pretax(1_000_000.0)])).snapshots;
    assert_cents(years[0].contributions, HSA_MAXIMUM, "2026: into the HSA");
    assert_cents(years[0].taxes, 0.0, "2026: tax");
    assert_cents(years[0].magi, 0.0, "2026: MAGI");
    assert_cents(years[1].withdrawals["ira"], 48_377.27, "2027: withdrawal");
    assert_cents(years[1].taxes, 2_977.27, "2027: tax");
    assert_cents(years[1].magi, 42_977.27, "2027: MAGI");
}

/// Social Security is the only other income: $30,000 a year, 70% of the
/// benefit at full retirement age, claimed at 62. $60,000 of spending and
/// the HSA leave 35,400 to come from the IRA after tax.
///
/// Worksheet 1, with W withdrawn: W + 15,000 - 5,400 = W + 9,600. Over the
/// $34,000 adjusted base, so taxable benefits are
///   85% x (W + 9,600 - 34,000) + 4,500 = 85% x W - 16,240
/// Taxable income = W - 5,400 + 85% x W - 16,240 - 16,100
///                = 185% x W - 37,740
/// Tax, 12% row = 1,240 + 12% x (185% x W - 37,740 - 12,400)
///              = 22.2% x W - 4,776.80
///   77.8% x W = 30,623.20 -> W = 39,361.44, tax $3,961.44
/// MAGI (IRC 36B(d)(2)(B)) counts the whole benefit:
///   39,361.44 - 5,400 + 30,000 = $63,961.44
#[test]
fn the_deduction_lowers_how_much_social_security_is_taxed() {
    let mut plan = retiree(60_000.0, vec![pretax(1_000_000.0)]);
    plan.social_security = vec![SocialSecurityBenefit {
        id: "p1-ss".to_string(),
        owner: "p1".to_string(),
        benefit_at_fra: 30_000.0 / 0.70,
        full_retirement_age: None,
        claiming_age: 62,
        cola_override: None,
    }];
    let year = first_year(&plan);
    assert_cents(year.income, 30_000.0, "benefit");
    assert_cents(year.withdrawals["ira"], 39_361.44, "withdrawal");
    assert_cents(year.taxes, 3_961.44, "federal tax");
    assert_cents(year.magi, 63_961.44, "MAGI");
}

/// Worksheet 1 on its own, with a benefit and an HSA deduction and nothing
/// else: the deduction comes off half the benefit, not only off other
/// income. The benefit is far above a real one, because the standard
/// deduction hides the difference at any ordinary figure.
///   140,000 / 2 - 5,400 = 64,600
///   85% x (64,600 - 34,000) + 4,500 = 30,510 taxable
///   AGI 30,510 - 5,400 = 25,110; less 16,100 = 9,010; 10% = $901
/// Taking the adjustment as zero once other income is zero would tax 35,100
/// of the benefit and charge $1,384.
#[test]
fn the_deduction_comes_off_half_the_benefit() {
    let model = BracketTax::new(
        &TaxFigures::tax_year_2026(),
        FilingStatus::Single,
        StateTaxProfile::none(),
        PriceLevel::Constant(0.0),
        2026,
        vec![],
    );
    let income = IncomeBreakdown {
        ordinary: -HSA_MAXIMUM,
        social_security: 140_000.0,
        ..Default::default()
    };
    assert_cents(model.tax(&income, 0).tax, 901.0, "benefit and HSA alone");
}

/// A MAGI target of $50,000. The deduction is room under it, so the IRA
/// gives 55,400 and MAGI lands on the target; the Roth covers the rest.
///   Taxable income 50,000 - 16,100 = 33,900
///   Tax = 1,240 + 12% x 21,500 = $3,820
///   Roth = 80,000 + 5,400 + 3,820 - 55,400 = $33,820
#[test]
fn the_deduction_makes_room_under_a_magi_target() {
    let roth = account("roth", AccountKind::Roth, 500_000.0, Some(0.0));
    let mut plan = retiree(80_000.0, vec![pretax(1_000_000.0), roth]);
    plan.assumptions.drawdown = phase(PhaseRule::MagiTarget { target: 50_000.0 }, &[]);
    let year = first_year(&plan);
    assert_cents(year.withdrawals["ira"], 55_400.0, "from the IRA");
    assert_cents(year.withdrawals["roth"], 33_820.0, "from the Roth");
    assert_cents(year.taxes, 3_820.0, "federal tax");
    assert_cents(year.magi, 50_000.0, "MAGI");
}

/// A couple whose second member dies in June 2026: a joint return that year,
/// a Single one from 2027. The survivor goes on paying into their own HSA.
///
/// 2026, joint, both under 65: deduction $32,200; Table 1's 12% row is
/// $2,480 plus 12% over $24,800.
///   tax = 2,480 + 12% x (W - 5,400 - 32,200 - 24,800) = 12% x W - 5,008
///   88% x W = 80,392 -> W = 91,354.55, tax $5,954.55
/// 2027, Single: the figures of the first test, $11,243.59.
#[test]
fn a_survivor_filing_single_keeps_the_deduction() {
    let mut plan = retiree(80_000.0, vec![pretax(1_000_000.0)]);
    let mut spouse = person("p2", 1966);
    spouse.birth = YearMonth::new(1966, 6);
    spouse.life_expectancy_age = 60;
    plan.people.push(spouse);
    plan.assumptions.filing_status = FilingStatus::MarriedFilingJointly;
    let years = project(&plan).snapshots;
    assert_cents(years[0].taxes, 5_954.55, "2026: joint tax");
    assert_cents(years[0].magi, 85_954.55, "2026: MAGI");
    assert_cents(years[1].taxes, 11_243.59, "2027: Single tax");
    assert_cents(years[1].magi, 91_243.59, "2027: MAGI");
}

/// A 401(k) deferral comes out of pay, so it shelters no more than the pay:
/// $10,000 of salary and $20,000 deferred. The spare 10,000 does not come
/// off the IRA withdrawal, with an HSA contribution beside it or without.
///
/// Without one, 60,000 of spending needs 70,000 from the IRA after tax:
///   tax = 5,800 + 22% x (W - 16,100 - 50,400) = 22% x W - 8,830
///   78% x W = 61,170 -> W = 78,423.08, tax $8,423.08, MAGI $78,423.08
/// With one, 75,400, and 5,400 less of W is income: W = 83,823.08, and the
/// same tax and MAGI. Money that goes straight to an HSA costs no tax.
#[test]
fn deferring_more_than_pay_shelters_nothing_else() {
    let mut plan = retiree(60_000.0, vec![pretax(1_000_000.0)]);
    plan.people[0].retirement = YearMonth::new(2030, 1);
    plan.streams
        .push(stream("salary", StreamDirection::Income, 10_000.0));
    let mut workplace = account("401k", AccountKind::TraditionalPreTax, 0.0, None);
    workplace.plan_type = PlanType::EmployerPlan;
    workplace.contributions = vec![Contribution::until_retirement(
        "deferral",
        ContributionRule::FlatAmount {
            amount: 20_000.0,
            growth: GrowthRule::None,
        },
        &"p1".to_string(),
    )];
    plan.accounts.push(workplace);

    let with_hsa = first_year(&plan);
    assert_cents(with_hsa.withdrawals["ira"], 83_823.08, "HSA: withdrawal");
    assert_cents(with_hsa.taxes, 8_423.08, "HSA: tax");
    assert_cents(with_hsa.magi, 78_423.08, "HSA: MAGI");

    plan.accounts.retain(|a| a.kind != AccountKind::Hsa);
    let without = &project(&plan).snapshots[0];
    assert_cents(without.withdrawals["ira"], 78_423.08, "withdrawal");
    assert_cents(without.taxes, 8_423.08, "tax");
    assert_cents(without.magi, 78_423.08, "MAGI");
}

/// The 10% additional tax is on the distribution, which the deduction does
/// not make any smaller. Age 50, so $4,400 with no catch-up; 40,000 of
/// spending.
///   penalty = 10% x W
///   income tax = 1,240 + 12% x (W - 4,400 - 16,100 - 12,400)
///              = 12% x W - 2,708
///   78% x W = 41,692 -> W = 53,451.28
///   penalty $5,345.13, income tax $3,706.15, together $9,051.28
#[test]
fn the_early_withdrawal_penalty_ignores_the_deduction() {
    let mut plan = retiree(40_000.0, vec![pretax(1_000_000.0)]);
    plan.people[0].birth = YearMonth::new(1976, 1);
    let year = &project(&plan).snapshots[0];
    assert_cents(year.contributions, 4_400.0, "into the HSA");
    assert_cents(year.withdrawals["ira"], 53_451.28, "withdrawal");
    assert_cents(year.early_withdrawal_penalty, 5_345.13, "penalty");
    assert_cents(year.taxes, 9_051.28, "tax with the penalty");
}

/// A year lived on a brokerage account, half of it gain: the deduction comes
/// off the gain, for both returns. An invented state that starts from
/// federal AGI, allows $5,000 and charges 5%.
///
/// Selling G realizes G / 2. State tax = 5% x (G / 2 - 5,400 - 5,000)
/// = 2.5% x G - 520. Federal taxable income G / 2 - 21,500 is under the
/// $49,450 maximum zero rate amount, so nothing is owed there.
///   97.5% x G = 65,400 - 520 -> G = 66,543.59, tax $1,143.59
///   MAGI = 33,271.79 - 5,400 = $27,871.79
#[test]
fn the_deduction_comes_off_capital_gains_and_the_state_base() {
    let brokerage = account(
        "brokerage",
        AccountKind::Taxable,
        1_000_000.0,
        Some(500_000.0),
    );
    let mut plan = retiree(60_000.0, vec![brokerage]);
    plan.assumptions.state_tax = StateTaxProfile {
        standard_deduction: 5_000.0,
        brackets: vec![TaxBracket {
            up_to: None,
            rate: 0.05,
        }],
        ..StateTaxProfile::none()
    };
    let year = first_year(&plan);
    assert_cents(year.withdrawals["brokerage"], 66_543.59, "sold");
    assert_cents(year.taxes, 1_143.59, "state tax");
    assert_cents(year.magi, 27_871.79, "MAGI");
}
