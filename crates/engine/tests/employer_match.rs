//! Employer contributions: the non-elective percent of salary, the tiered
//! match, the limit bucket both are held to, and where the dollars land.
//!
//! One person on a $200k salary, 2026 start, born 1980 (so 46 in the first
//! year — no catch-up tier in play). Zero market return, so a balance is the
//! running sum of what went in.

use engine::model::PriceLevel;
use engine::model::TaxFigures;
use engine::model::{
    Account, AccountKind, AllocationRef, Assumptions, CashFlowStream, Contribution,
    ContributionRule, EmployerMatch, FilingStatus, GrowthRule, MatchDestination, MatchTier,
    PeriodLength, Person, Plan, PlanType, SimConfig, StateTaxProfile, StreamBoundary,
    StreamDirection, StreamKind, YearMonth, SCHEMA_VERSION,
};
use engine::strategies::{FixedReturns, FlatTax, ProportionalDrawdown};
use engine::{simulate, Projection};

const SALARY: f64 = 200_000.0;
const TAX_RATE: f64 = 0.2;

/// "100% of the first 3% of salary, then 50% of the next 2%" — the shape a
/// real plan document uses, and the reason a single flat percentage would
/// not do.
fn two_tier() -> Vec<MatchTier> {
    vec![
        MatchTier {
            employee_percent: 0.03,
            match_percent: 1.0,
        },
        MatchTier {
            employee_percent: 0.02,
            match_percent: 0.5,
        },
    ]
}

fn account(id: &str, kind: AccountKind, contribution: ContributionRule) -> Account {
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
            contribution,
            &"p1".to_string(),
        )],
        one_time_contributions: vec![],
        employer_match: None,
        rule_of_55: false,
    }
}

fn plan_with(accounts: Vec<Account>) -> Plan {
    let person = "p1".to_string();
    Plan {
        id: "match".to_string(),
        schema_version: SCHEMA_VERSION,
        name: "match".to_string(),
        sample: false,
        people: vec![Person {
            id: person.clone(),
            name: "Saver".to_string(),
            birth: YearMonth::new(1980, 1),
            retirement: YearMonth::new(2050, 1),
            life_expectancy_age: 48,
        }],
        accounts,
        streams: vec![
            CashFlowStream {
                id: "salary".to_string(),
                name: "Salary".to_string(),
                owner: Some(person.clone()),
                direction: StreamDirection::Income,
                annual_amount: SALARY,
                start: StreamBoundary::PlanStart,
                end: StreamBoundary::AtRetirement(person),
                growth: GrowthRule::None,
                survivor_percentage: None,
                kind: StreamKind::General,
            },
            CashFlowStream {
                id: "spending".to_string(),
                name: "Spending".to_string(),
                owner: None,
                direction: StreamDirection::Expense,
                annual_amount: 1.0,
                start: StreamBoundary::PlanStart,
                end: StreamBoundary::PlanEnd,
                growth: GrowthRule::None,
                survivor_percentage: None,
                kind: StreamKind::General,
            },
        ],
        social_security: vec![],
        assumptions: Assumptions {
            inflation: 0.0,
            strategy_returns: Default::default(),
            filing_status: FilingStatus::Single,
            state_tax: StateTaxProfile::none(),
            plan_end_age: 48,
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

fn run(plan: &Plan) -> Projection {
    assert!(plan.validate().is_empty(), "{:?}", plan.validate());
    let returns = FixedReturns::new(
        &plan.assumptions.strategy_returns,
        plan.sim_config.period.months(),
    );
    simulate(
        plan,
        &TaxFigures::tax_year_2026(),
        &returns,
        &FlatTax { rate: TAX_RATE },
        &ProportionalDrawdown,
        0,
    )
}

fn assert_close(actual: f64, expected: f64, label: &str) {
    assert!(
        (actual - expected).abs() < 1e-6,
        "{label}: expected {expected}, got {actual}"
    );
}

#[test]
fn a_two_tier_match_pays_each_tier_at_its_own_rate() {
    // Employee defers 8%: the first 3% matched at 100%, the next 2% at 50%,
    // and the 3% above the tiers earns nothing. 3% + 1% = 4% of salary.
    let mut plan = plan_with(vec![account(
        "401k",
        AccountKind::TraditionalPreTax,
        ContributionRule::PercentOfSalary {
            percent: 0.08,
            step_up: None,
        },
    )]);
    plan.accounts[0].employer_match = Some(EmployerMatch {
        nonelective_percent: 0.0,
        tiers: two_tier(),
        destination: MatchDestination::PreTax,
        deposit_into: None,
    });

    let p0 = &run(&plan).snapshots[0];
    assert_close(p0.contributions, 0.08 * SALARY, "employee defers 8%");
    assert_close(p0.employer_match, 0.04 * SALARY, "3% + 1% of salary");
    // Employer money raises the balance without passing through household
    // cash — so it is not in `contributions`, and income is untouched.
    assert_close(p0.income, SALARY, "match is not income");
    assert_close(p0.balances["401k"], 0.12 * SALARY, "both land in the plan");
}

#[test]
fn a_partial_deferral_only_reaches_the_tiers_it_pays_for() {
    let mut plan = plan_with(vec![account(
        "401k",
        AccountKind::TraditionalPreTax,
        ContributionRule::PercentOfSalary {
            percent: 0.02,
            step_up: None,
        },
    )]);
    plan.accounts[0].employer_match = Some(EmployerMatch {
        nonelective_percent: 0.0,
        tiers: two_tier(),
        destination: MatchDestination::PreTax,
        deposit_into: None,
    });

    let p0 = &run(&plan).snapshots[0];
    // 2% is inside the first tier only, matched at 100%.
    assert_close(p0.employer_match, 0.02 * SALARY, "first tier only");
}

#[test]
fn the_match_is_not_reduced_when_the_employee_hits_the_deferral_limit() {
    // This is the failure mode the issue exists to prevent: matched dollars
    // do not count against the employee elective-deferral limit, so clamping
    // the employee's own 20%-of-salary deferral must leave the match whole.
    let mut plan = plan_with(vec![account(
        "401k",
        AccountKind::TraditionalPreTax,
        ContributionRule::PercentOfSalary {
            percent: 0.20,
            step_up: None,
        },
    )]);
    plan.accounts[0].employer_match = Some(EmployerMatch {
        nonelective_percent: 0.0,
        tiers: two_tier(),
        destination: MatchDestination::PreTax,
        deposit_into: None,
    });

    let projection = run(&plan);
    let p0 = &projection.snapshots[0];
    assert_close(
        p0.contributions,
        TaxFigures::tax_year_2026()
            .contribution_limits
            .employer_plan,
        "employee deferrals held to their own limit",
    );
    assert_close(
        p0.employer_match,
        0.04 * SALARY,
        "the full match, untouched by the employee's clamp",
    );
    // The clamp that did happen is the employee's, not the match's.
    assert!(
        projection
            .warnings
            .iter()
            .all(|w| !matches!(w, engine::SimWarning::AnnualAdditionsClamped { .. })),
        "415(c) was nowhere near: {:?}",
        projection.warnings
    );
}

/// The first year's tax with the match sent to `destination`, or with no
/// employer contribution at all. Everything else is identical, so any
/// difference is what the employer's money does to the bill.
fn taxes_with(destination: Option<MatchDestination>) -> f64 {
    let mut plan = plan_with(vec![
        account(
            "401k",
            AccountKind::TraditionalPreTax,
            ContributionRule::PercentOfSalary {
                percent: 0.08,
                step_up: None,
            },
        ),
        account(
            "roth-401k",
            AccountKind::Roth,
            ContributionRule::FlatAmount {
                amount: 0.0,
                growth: GrowthRule::None,
            },
        ),
    ]);
    plan.accounts[0].employer_match = destination.map(|destination| EmployerMatch {
        nonelective_percent: 0.0,
        tiers: two_tier(),
        destination,
        deposit_into: None,
    });
    let projection = run(&plan);
    let p0 = &projection.snapshots[0];
    if let Some(destination) = destination {
        assert_close(p0.employer_match, 0.04 * SALARY, "match paid either way");
        // Whichever way it is sent, it lands in the account whose tax
        // treatment matches — never merely labelled as one thing while
        // sitting in another.
        let landed = if destination == MatchDestination::Roth {
            &p0.balances["roth-401k"]
        } else {
            &p0.balances["401k"]
        };
        assert!(
            *landed >= 0.04 * SALARY,
            "match landed in the right account"
        );
    }
    p0.taxes
}

#[test]
fn a_pretax_match_leaves_the_years_tax_unchanged() {
    // The employer's money was never in salary, so there is nothing to
    // deduct it from: the bill is what it would be with no match at all.
    assert_close(
        taxes_with(Some(MatchDestination::PreTax)),
        taxes_with(None),
        "a pre-tax match is neither income nor a deduction",
    );
}

#[test]
fn a_roth_match_is_taxed_on_top_of_salary() {
    // Roth employer money is income to the employee in the year it goes in.
    assert_close(
        taxes_with(Some(MatchDestination::Roth)) - taxes_with(None),
        0.04 * SALARY * TAX_RATE,
        "a Roth match adds its own amount to ordinary income",
    );
}

#[test]
fn a_roth_match_is_taxed_even_when_deferrals_exceed_pay() {
    // Deferrals cannot push earned income below zero, and that floor must
    // not swallow the employer's Roth money, which is separate income. A
    // $20,000 salary deferring a flat $24,000 leaves no taxable wages, and
    // the 4%-of-salary match is still taxed.
    let taxes_at = |destination: Option<MatchDestination>| {
        let mut plan = plan_with(vec![
            account(
                "401k",
                AccountKind::TraditionalPreTax,
                ContributionRule::FlatAmount {
                    amount: 24_000.0,
                    growth: GrowthRule::None,
                },
            ),
            account(
                "roth-401k",
                AccountKind::Roth,
                ContributionRule::FlatAmount {
                    amount: 0.0,
                    growth: GrowthRule::None,
                },
            ),
        ]);
        plan.streams[0].annual_amount = 20_000.0;
        plan.accounts[0].employer_match = destination.map(|destination| EmployerMatch {
            nonelective_percent: 0.0,
            tiers: two_tier(),
            destination,
            deposit_into: None,
        });
        let p0 = &run(&plan).snapshots[0];
        // Deferring more than pay means drawing on the portfolio to cover
        // it. This test is about the bill on income, so the draw's own tax
        // comes out.
        p0.taxes - p0.withdrawal_taxes
    };

    assert_close(taxes_at(None), 0.0, "deferrals cover the whole salary");
    assert_close(
        taxes_at(Some(MatchDestination::Roth)),
        0.04 * 20_000.0 * TAX_RATE,
        "the Roth match is taxed regardless",
    );
}

#[test]
fn a_match_with_nowhere_to_land_is_reported_rather_than_mis_taxed() {
    // A pre-tax match on a plan whose only employer account is Roth. Putting
    // the money there anyway would make it withdraw untaxed forever.
    let mut plan = plan_with(vec![account(
        "roth-401k",
        AccountKind::Roth,
        ContributionRule::PercentOfSalary {
            percent: 0.08,
            step_up: None,
        },
    )]);
    plan.accounts[0].employer_match = Some(EmployerMatch {
        nonelective_percent: 0.0,
        tiers: two_tier(),
        destination: MatchDestination::PreTax,
        deposit_into: None,
    });

    let projection = run(&plan);
    assert_close(projection.snapshots[0].employer_match, 0.0, "not deposited");
    assert!(
        projection
            .warnings
            .iter()
            .any(|w| matches!(w, engine::SimWarning::MatchUnallocated { .. })),
        "reported: {:?}",
        projection.warnings
    );
}

#[test]
fn deferrals_plus_match_are_held_to_the_annual_additions_cap() {
    // A deliberately extravagant formula so 415(c) is what bites, not the
    // employee's limit: 200% on the first 25% of salary.
    let mut plan = plan_with(vec![account(
        "401k",
        AccountKind::TraditionalPreTax,
        ContributionRule::FederalMaximum,
    )]);
    plan.accounts[0].employer_match = Some(EmployerMatch {
        nonelective_percent: 0.0,
        tiers: vec![MatchTier {
            employee_percent: 0.25,
            match_percent: 2.0,
        }],
        destination: MatchDestination::PreTax,
        deposit_into: None,
    });

    let projection = run(&plan);
    let p0 = &projection.snapshots[0];
    let cap =
        TaxFigures::tax_year_2026().annual_additions_limit(46, 2026, &PriceLevel::Constant(0.0));
    assert_close(
        p0.contributions + p0.employer_match,
        cap,
        "annual additions held to 415(c)",
    );
    assert_close(
        p0.contributions,
        TaxFigures::tax_year_2026()
            .contribution_limits
            .employer_plan,
        "the employee's own deferrals are untouched — only the match gives way",
    );
    assert!(
        projection
            .warnings
            .iter()
            .any(|w| matches!(w, engine::SimWarning::AnnualAdditionsClamped { .. })),
        "reported: {:?}",
        projection.warnings
    );
}

#[test]
fn the_annual_additions_cap_is_far_above_the_deferral_limit() {
    // The distinction this whole issue rests on: folding a match into the
    // employee figure would clamp it at the deferral limit instead.
    assert!(
        TaxFigures::tax_year_2026().annual_additions_limit(46, 2026, &PriceLevel::Constant(0.0))
            > 2.0
                * TaxFigures::tax_year_2026()
                    .contribution_limits
                    .employer_plan,
    );
}

#[test]
fn no_salary_means_nothing_from_the_employer() {
    // Both halves are percentages *of salary*. Past retirement there is
    // none, so neither pays even though the formula is still declared —
    // and the non-elective share is the one at risk here, since it does not
    // need a deferral to stop it.
    let mut plan = plan_with(vec![account(
        "401k",
        AccountKind::TraditionalPreTax,
        ContributionRule::PercentOfSalary {
            percent: 0.08,
            step_up: None,
        },
    )]);
    plan.accounts[0].employer_match = Some(EmployerMatch {
        nonelective_percent: 0.03,
        tiers: two_tier(),
        destination: MatchDestination::PreTax,
        deposit_into: None,
    });
    plan.people[0].retirement = YearMonth::new(2027, 1);

    let projection = run(&plan);
    assert_close(
        projection.snapshots[0].employer_match,
        0.07 * SALARY,
        "working: 3% non-elective + 4% matched",
    );
    assert_close(projection.snapshots[1].employer_match, 0.0, "retired");
}

#[test]
fn a_non_elective_contribution_is_paid_to_an_employee_who_defers_nothing() {
    // The gap #160 closes. The employer's plan document puts in 10% of pay
    // and asks for nothing in return, so an employee contributing zero
    // still gets the full 10% — a formula built out of match tiers would
    // pay nothing here, because there is no deferral for a tier to bite on.
    let mut plan = plan_with(vec![account(
        "401k",
        AccountKind::TraditionalPreTax,
        ContributionRule::PercentOfSalary {
            percent: 0.0,
            step_up: None,
        },
    )]);
    plan.accounts[0].employer_match = Some(EmployerMatch {
        nonelective_percent: 0.10,
        tiers: vec![],
        destination: MatchDestination::PreTax,
        deposit_into: None,
    });

    let p0 = &run(&plan).snapshots[0];
    assert_close(p0.contributions, 0.0, "the employee defers nothing");
    assert_close(p0.employer_match, 0.10 * SALARY, "the employer pays anyway");
    assert_close(
        p0.balances["401k"],
        0.10 * SALARY,
        "and it lands in the plan",
    );
}

#[test]
fn a_non_elective_contribution_does_not_move_with_the_deferral() {
    // The other half of the same point: the figure is a percentage of
    // salary, not of what the employee put in, so doubling the deferral
    // leaves it exactly where it was.
    let employer_at = |deferral: f64| {
        let mut plan = plan_with(vec![account(
            "401k",
            AccountKind::TraditionalPreTax,
            ContributionRule::PercentOfSalary {
                percent: deferral,
                step_up: None,
            },
        )]);
        plan.accounts[0].employer_match = Some(EmployerMatch {
            nonelective_percent: 0.10,
            tiers: vec![],
            destination: MatchDestination::PreTax,
            deposit_into: None,
        });
        run(&plan).snapshots[0].employer_match
    };

    assert_close(employer_at(0.03), 0.10 * SALARY, "3% deferral");
    assert_close(employer_at(0.06), 0.10 * SALARY, "6% deferral");
}

#[test]
fn a_non_elective_contribution_stacks_on_the_tiers() {
    // A plan with both: 3% of salary outright, plus the two-tier match an
    // 8% deferral earns. The two are independent and sum.
    let mut plan = plan_with(vec![account(
        "401k",
        AccountKind::TraditionalPreTax,
        ContributionRule::PercentOfSalary {
            percent: 0.08,
            step_up: None,
        },
    )]);
    plan.accounts[0].employer_match = Some(EmployerMatch {
        nonelective_percent: 0.03,
        tiers: two_tier(),
        destination: MatchDestination::PreTax,
        deposit_into: None,
    });

    let p0 = &run(&plan).snapshots[0];
    assert_close(p0.employer_match, 0.07 * SALARY, "3% + (3% + 1%)");
}

#[test]
fn a_non_elective_contribution_is_held_to_the_annual_additions_cap() {
    // Employer money, so it escapes the employee's deferral limit and meets
    // 415(c) instead — the same cap the match is held to. 25% of a $200k
    // salary on top of a maxed-out deferral clears it.
    let mut plan = plan_with(vec![account(
        "401k",
        AccountKind::TraditionalPreTax,
        ContributionRule::FederalMaximum,
    )]);
    plan.accounts[0].employer_match = Some(EmployerMatch {
        nonelective_percent: 0.25,
        tiers: vec![],
        destination: MatchDestination::PreTax,
        deposit_into: None,
    });

    let projection = run(&plan);
    let p0 = &projection.snapshots[0];
    let cap =
        TaxFigures::tax_year_2026().annual_additions_limit(46, 2026, &PriceLevel::Constant(0.0));
    assert!(
        0.25 * SALARY + p0.contributions > cap,
        "the formula has to exceed the cap for this to test anything",
    );
    assert_close(
        p0.contributions + p0.employer_match,
        cap,
        "annual additions held to 415(c)",
    );
    assert!(
        projection
            .warnings
            .iter()
            .any(|w| matches!(w, engine::SimWarning::AnnualAdditionsClamped { .. })),
        "reported: {:?}",
        projection.warnings
    );
}

#[test]
fn an_employer_band_that_pays_nothing_at_all_is_rejected() {
    // No tiers and no non-elective percent: the band is switched on and
    // contributes nothing, which is a mistake rather than a plan.
    let mut plan = plan_with(vec![account(
        "401k",
        AccountKind::TraditionalPreTax,
        ContributionRule::PercentOfSalary {
            percent: 0.08,
            step_up: None,
        },
    )]);
    plan.accounts[0].employer_match = Some(EmployerMatch {
        nonelective_percent: 0.0,
        tiers: vec![],
        destination: MatchDestination::PreTax,
        deposit_into: None,
    });
    let errors = plan.validate();
    assert!(
        errors
            .iter()
            .any(|e| e.field == "accounts[0].employer_match"),
        "an employer band paying nothing: {errors:?}"
    );

    // The same band with a non-elective percent is a complete plan.
    plan.accounts[0]
        .employer_match
        .as_mut()
        .expect("just set")
        .nonelective_percent = 0.03;
    assert!(
        plan.validate().is_empty(),
        "tiers are optional once the employer adds a percent: {:?}",
        plan.validate()
    );
}

#[test]
fn a_non_elective_percent_outside_zero_to_one_is_rejected() {
    let mut plan = plan_with(vec![account(
        "401k",
        AccountKind::TraditionalPreTax,
        ContributionRule::PercentOfSalary {
            percent: 0.08,
            step_up: None,
        },
    )]);
    plan.accounts[0].employer_match = Some(EmployerMatch {
        nonelective_percent: 1.5,
        tiers: vec![],
        destination: MatchDestination::PreTax,
        deposit_into: None,
    });
    assert!(
        plan.validate()
            .iter()
            .any(|e| e.field == "accounts[0].employer_match"),
        "150% of salary is not a plan document",
    );
}

#[test]
fn a_match_needs_an_employer_plan_to_sit_on() {
    let mut plan = plan_with(vec![account(
        "roth-ira",
        AccountKind::Roth,
        ContributionRule::FlatAmount {
            amount: 0.0,
            growth: GrowthRule::None,
        },
    )]);
    plan.accounts[0].plan_type = PlanType::Ira;
    plan.accounts[0].employer_match = Some(EmployerMatch {
        nonelective_percent: 0.0,
        tiers: two_tier(),
        destination: MatchDestination::Roth,
        deposit_into: None,
    });
    let errors = plan.validate();
    assert!(
        errors
            .iter()
            .any(|e| e.field == "accounts[0].employer_match"),
        "an IRA has no employer to match: {errors:?}"
    );
}

/// The employer pays into a contract of its own — TIAA keeps the employer's
/// and the employee's money in separate contracts of the same kind (#175).
/// Named, the employer's dollars land there and the employee's stay put.
#[test]
fn a_named_account_receives_the_employer_money_even_of_the_same_kind() {
    let mut plan = plan_with(vec![
        account(
            "employee-contract",
            AccountKind::TraditionalPreTax,
            ContributionRule::PercentOfSalary {
                percent: 0.08,
                step_up: None,
            },
        ),
        account(
            "employer-contract",
            AccountKind::TraditionalPreTax,
            ContributionRule::FlatAmount {
                amount: 0.0,
                growth: GrowthRule::None,
            },
        ),
    ]);
    plan.accounts[0].employer_match = Some(EmployerMatch {
        nonelective_percent: 0.0,
        tiers: two_tier(),
        destination: MatchDestination::PreTax,
        deposit_into: Some("employer-contract".to_string()),
    });
    assert_eq!(plan.validate(), vec![]);

    let p0 = &run(&plan).snapshots[0];
    assert_close(
        p0.balances["employee-contract"],
        0.08 * SALARY,
        "only the employee's own deferral",
    );
    assert_close(
        p0.balances["employer-contract"],
        0.04 * SALARY,
        "the whole match, in the contract named",
    );
}

/// A Roth deferral with a pre-tax match, and two pre-tax employer plans to
/// choose from — the current job's and an old one's, listed first.
fn roth_deferral_with_an_old_401k(deposit_into: Option<&str>) -> Plan {
    let mut plan = plan_with(vec![
        account(
            "old-401k",
            AccountKind::TraditionalPreTax,
            ContributionRule::FlatAmount {
                amount: 0.0,
                growth: GrowthRule::None,
            },
        ),
        account(
            "roth-403b",
            AccountKind::Roth,
            ContributionRule::PercentOfSalary {
                percent: 0.08,
                step_up: None,
            },
        ),
        account(
            "pretax-403b",
            AccountKind::TraditionalPreTax,
            ContributionRule::FlatAmount {
                amount: 0.0,
                growth: GrowthRule::None,
            },
        ),
    ]);
    plan.accounts[1].employer_match = Some(EmployerMatch {
        nonelective_percent: 0.0,
        tiers: two_tier(),
        destination: MatchDestination::PreTax,
        deposit_into: deposit_into.map(str::to_string),
    });
    plan
}

#[test]
fn left_unnamed_the_match_keeps_the_first_account_rule() {
    // Pins the pre-#175 rule a saved plan still projects by: plan order
    // picks the old employer's 401(k), because it is listed first.
    let plan = roth_deferral_with_an_old_401k(None);
    let p0 = &run(&plan).snapshots[0];
    assert_close(p0.balances["old-401k"], 0.04 * SALARY, "first pre-tax plan");
    assert_close(p0.balances["pretax-403b"], 0.0, "not reached");
}

#[test]
fn naming_the_account_overrides_plan_order() {
    let plan = roth_deferral_with_an_old_401k(Some("pretax-403b"));
    assert_eq!(plan.validate(), vec![]);
    let p0 = &run(&plan).snapshots[0];
    assert_close(p0.balances["old-401k"], 0.0, "the old plan is left alone");
    assert_close(p0.balances["pretax-403b"], 0.04 * SALARY, "the one named");
    assert_close(p0.balances["roth-403b"], 0.08 * SALARY, "deferral unmoved");
}

fn deposit_errors(plan: &Plan) -> Vec<String> {
    plan.validate()
        .into_iter()
        .filter(|e| e.field == "accounts[1].employer_match.deposit_into")
        .map(|e| e.message)
        .collect()
}

#[test]
fn a_named_account_must_exist() {
    let plan = roth_deferral_with_an_old_401k(Some("gone"));
    assert_eq!(deposit_errors(&plan).len(), 1);
}

#[test]
fn a_named_account_must_be_the_kind_the_money_goes_in_as() {
    // The kind is the tax treatment: a pre-tax match parked in a Roth
    // account would be withdrawn untaxed.
    let plan = roth_deferral_with_an_old_401k(Some("roth-403b"));
    assert_eq!(
        deposit_errors(&plan).len(),
        1,
        "pre-tax money, Roth account"
    );
}

#[test]
fn a_named_account_must_be_the_same_persons_employer_plan() {
    let mut plan = roth_deferral_with_an_old_401k(Some("pretax-403b"));
    plan.accounts[2].plan_type = PlanType::Ira;
    assert_eq!(deposit_errors(&plan).len(), 1, "an IRA has no employer");

    let mut plan = roth_deferral_with_an_old_401k(Some("pretax-403b"));
    plan.accounts[2].owner = "p2".to_string();
    assert!(
        !deposit_errors(&plan).is_empty(),
        "someone else's plan is not this employer's to pay into",
    );
}
