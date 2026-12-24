//! Survivor modelling (#34): what changes for a household after the first
//! death — Social Security dropping to the larger benefit, filing status,
//! the household spending step-down, and pension survivor percentages.
//!
//! Every fixture runs with zero inflation, zero returns, and zero COLA, so
//! the figures asserted below are the transition itself and nothing else.

use engine::model::TaxFigures;
use engine::model::{
    Assumptions, CashFlowStream, FilingStatus, FullRetirementAge, GrowthRule, PeriodLength, Person,
    Plan, SimConfig, SocialSecurityBenefit, SocialSecurityReduction, StateTaxProfile,
    StreamBoundary, StreamDirection, StreamKind, YearMonth, SCHEMA_VERSION,
};
use engine::run_deterministic;
use engine::sim::Projection;

const START: YearMonth = YearMonth {
    year: 2030,
    month: 1,
};

/// `first` (born 1960-01, dies at 75 → 2035-01) is outlived by `second`
/// (dies at 85 → 2045-01). Both are already retired at the plan start, so
/// nothing but the streams under test moves.
fn household() -> Plan {
    Plan {
        id: "survivor-test".to_string(),
        schema_version: SCHEMA_VERSION,
        name: "survivor-test".to_string(),
        sample: false,
        people: vec![
            person(
                "first",
                YearMonth {
                    year: 1960,
                    month: 1,
                },
                75,
            ),
            person(
                "second",
                YearMonth {
                    year: 1960,
                    month: 1,
                },
                85,
            ),
        ],
        accounts: vec![],
        streams: vec![],
        social_security: vec![],
        assumptions: Assumptions {
            inflation: 0.0,
            strategy_returns: Default::default(),
            filing_status: FilingStatus::Single,
            state_tax: StateTaxProfile::none(),
            plan_end_age: 95,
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

fn person(id: &str, birth: YearMonth, life_expectancy_age: u8) -> Person {
    Person {
        id: id.to_string(),
        name: id.to_string(),
        birth,
        retirement: YearMonth {
            year: 2025,
            month: 1,
        },
        life_expectancy_age,
    }
}

/// A benefit whose full retirement age and claiming age are both 70, so the
/// claiming adjustment is exactly 1.0 and `benefit_at_fra` is what is paid.
fn benefit(owner: &str, annual: f64) -> SocialSecurityBenefit {
    SocialSecurityBenefit {
        id: format!("ss-{owner}"),
        owner: owner.to_string(),
        benefit_at_fra: annual,
        full_retirement_age: Some(FullRetirementAge::new(70, 0)),
        claiming_age: 70,
        cola_override: None,
    }
}

fn stream(
    id: &str,
    owner: Option<&str>,
    direction: StreamDirection,
    annual: f64,
) -> CashFlowStream {
    CashFlowStream {
        id: id.to_string(),
        name: id.to_string(),
        owner: owner.map(str::to_string),
        direction,
        annual_amount: annual,
        start: StreamBoundary::PlanStart,
        end: StreamBoundary::PlanEnd,
        growth: GrowthRule::None,
        survivor_percentage: None,
        kind: StreamKind::General,
    }
}

fn year(projection: &Projection, year: i32) -> &engine::sim::PeriodSnapshot {
    projection
        .snapshots
        .iter()
        .find(|s| s.period_start.year == year)
        .unwrap_or_else(|| panic!("projection has a period for {year}"))
}

#[test]
fn the_first_death_is_the_earlier_expectancy_and_leaves_a_survivor() {
    let plan = household();
    let (month, decedent) = plan.first_death().expect("two people, two expectancies");
    assert_eq!(
        month,
        YearMonth {
            year: 2035,
            month: 1
        }
    );
    assert_eq!(decedent.id, "first");
}

/// One person cannot be survived, so nothing transitions — the whole
/// feature has to be inert for a solo plan.
#[test]
fn a_solo_plan_has_no_survivor_transition() {
    let mut plan = household();
    plan.people.truncate(1);
    assert!(plan.first_death().is_none());
}

/// The survivor keeps the larger of the two benefits, not both.
#[test]
fn social_security_drops_to_the_larger_benefit_at_the_first_death() {
    let mut plan = household();
    plan.social_security = vec![benefit("first", 40_000.0), benefit("second", 25_000.0)];
    let projection = run_deterministic(&plan, &TaxFigures::tax_year_2026());

    assert_eq!(year(&projection, 2034).income, 65_000.0);
    // `first` dies 2035-01, the exact start of the 2035 period: the
    // household draws one benefit for all of it, and it is the larger of
    // the two — the decedent's own, here.
    assert_eq!(year(&projection, 2035).income, 40_000.0);
    assert_eq!(year(&projection, 2044).income, 40_000.0);
}

/// The mirror case: when the survivor's own benefit is the larger one, they
/// keep drawing it unchanged and it is the decedent's that stops.
#[test]
fn a_survivor_with_the_larger_benefit_keeps_their_own() {
    let mut plan = household();
    plan.social_security = vec![benefit("first", 25_000.0), benefit("second", 40_000.0)];
    let projection = run_deterministic(&plan, &TaxFigures::tax_year_2026());

    assert_eq!(year(&projection, 2034).income, 65_000.0);
    assert_eq!(year(&projection, 2035).income, 40_000.0);
}

/// The common one-earner household: the survivor has no benefit of their
/// own on the plan and inherits the decedent's.
#[test]
fn a_survivor_with_no_benefit_of_their_own_inherits_the_decedents() {
    let mut plan = household();
    plan.social_security = vec![benefit("first", 40_000.0)];
    let projection = run_deterministic(&plan, &TaxFigures::tax_year_2026());

    assert_eq!(year(&projection, 2034).income, 40_000.0);
    assert_eq!(year(&projection, 2035).income, 40_000.0);
    assert_eq!(year(&projection, 2044).income, 40_000.0);

    // The inherited benefit is a stream the plan never wrote, so its income
    // is attributed under a synthesized id — and the projection lists that
    // id with a readable name, which is what lets a view label it (#67).
    let survivor = projection
        .streams
        .iter()
        .find(|s| s.id == "ss-survivor-second")
        .expect("the survivor benefit is listed among the run's streams");
    assert!(
        survivor.name.contains("survivor Social Security"),
        "{}",
        survivor.name
    );
    let after = year(&projection, 2044);
    assert_eq!(after.income_by_stream.len(), 1);
    assert_eq!(after.income_by_stream["ss-survivor-second"], 40_000.0);
}

/// A survivor who has not reached their own claiming age when the first
/// death happens steps up then, not at the death. That is a deliberate
/// simplification — a real survivor benefit can start at 60, independently
/// of one's own — because a plan carries one claiming age per person, and it
/// is pinned here.
#[test]
fn a_survivor_steps_up_no_earlier_than_their_own_claiming_age() {
    let mut plan = household();
    // `second` is born in 1970, so they turn 70 (their claiming age) in
    // 2040 — five years after `first` dies.
    plan.people[1] = person(
        "second",
        YearMonth {
            year: 1970,
            month: 1,
        },
        75,
    );
    plan.social_security = vec![benefit("first", 40_000.0), benefit("second", 25_000.0)];
    let projection = run_deterministic(&plan, &TaxFigures::tax_year_2026());

    assert_eq!(year(&projection, 2034).income, 40_000.0);
    assert_eq!(year(&projection, 2036).income, 0.0);
    assert_eq!(year(&projection, 2040).income, 40_000.0);
}

/// A survivor benefit goes to a spouse, and the model has no relationships
/// in it: with two people left there is no way to tell which of them it
/// transfers to. Such a household is left alone rather than guessed at —
/// each person keeps their own benefit to their own death.
#[test]
fn a_household_with_two_survivors_keeps_every_benefit_as_it_was() {
    let mut plan = household();
    plan.people.push(person(
        "third",
        YearMonth {
            year: 1960,
            month: 1,
        },
        90,
    ));
    plan.social_security = vec![
        benefit("first", 40_000.0),
        benefit("second", 25_000.0),
        benefit("third", 10_000.0),
    ];
    let projection = run_deterministic(&plan, &TaxFigures::tax_year_2026());

    assert_eq!(year(&projection, 2034).income, 75_000.0);
    // Only `first`'s own benefit stops, at their own death.
    assert_eq!(year(&projection, 2035).income, 35_000.0);
    // And `second`'s stops at theirs, leaving `third`'s alone.
    assert_eq!(year(&projection, 2045).income, 10_000.0);
}

/// The tax cliff: the same income, taxed against half the brackets. The
/// household files jointly through the year of the death — the IRS rule —
/// and Single from the year after.
#[test]
fn filing_status_becomes_single_the_year_after_the_first_death() {
    let mut plan = household();
    plan.assumptions.filing_status = FilingStatus::MarriedFilingJointly;
    // Household income, unowned and flat to the horizon, so the only thing
    // that changes across the transition is the bracket schedule.
    plan.streams = vec![stream("pension", None, StreamDirection::Income, 120_000.0)];
    let projection = run_deterministic(&plan, &TaxFigures::tax_year_2026());

    for y in [2034, 2035, 2036] {
        assert_eq!(year(&projection, y).income, 120_000.0, "income is flat");
    }
    assert_eq!(
        year(&projection, 2035).taxes,
        year(&projection, 2034).taxes,
        "the year of the death still files jointly"
    );
    assert!(
        year(&projection, 2036).taxes > year(&projection, 2035).taxes,
        "the survivor's bill rises on unchanged income: {} -> {}",
        year(&projection, 2035).taxes,
        year(&projection, 2036).taxes
    );
}

/// A household already filing Single has no status to lose.
#[test]
fn a_single_filer_household_sees_no_bracket_change() {
    let mut plan = household();
    plan.streams = vec![stream("pension", None, StreamDirection::Income, 120_000.0)];
    let projection = run_deterministic(&plan, &TaxFigures::tax_year_2026());

    assert_eq!(
        year(&projection, 2036).taxes,
        year(&projection, 2034).taxes,
        "Single stays Single"
    );
}

#[test]
fn household_expenses_step_down_at_the_first_death() {
    let mut plan = household();
    plan.assumptions.survivor_expense_factor = 0.7;
    plan.streams = vec![stream(
        "spending",
        None,
        StreamDirection::Expense,
        100_000.0,
    )];
    let projection = run_deterministic(&plan, &TaxFigures::tax_year_2026());

    assert_eq!(year(&projection, 2034).expenses, 100_000.0);
    assert_eq!(year(&projection, 2035).expenses, 70_000.0);
    assert_eq!(year(&projection, 2044).expenses, 70_000.0);
}

/// A death partway through a period splits it: the months before the death
/// bill at the household rate and the months after at the survivor's,
/// rather than the whole period going one way.
#[test]
fn the_step_down_is_prorated_within_the_period_of_the_death() {
    let mut plan = household();
    plan.assumptions.survivor_expense_factor = 0.7;
    // Born 1960-07, so `first` dies 2035-07 — half way through the period.
    plan.people[0] = person(
        "first",
        YearMonth {
            year: 1960,
            month: 7,
        },
        75,
    );
    plan.streams = vec![stream(
        "spending",
        None,
        StreamDirection::Expense,
        100_000.0,
    )];
    let projection = run_deterministic(&plan, &TaxFigures::tax_year_2026());

    let expected = 0.5 * 100_000.0 + 0.5 * 70_000.0;
    assert!(
        (year(&projection, 2035).expenses - expected).abs() < 1e-9,
        "expected {expected}, got {}",
        year(&projection, 2035).expenses
    );
    assert_eq!(year(&projection, 2036).expenses, 70_000.0);
}

/// The factor is the *household's* — an expense a person owns is theirs,
/// and its own end boundary is what says when it stops.
#[test]
fn a_person_owned_expense_is_not_stepped_down() {
    let mut plan = household();
    plan.assumptions.survivor_expense_factor = 0.7;
    plan.streams = vec![stream(
        "second-care",
        Some("second"),
        StreamDirection::Expense,
        100_000.0,
    )];
    let projection = run_deterministic(&plan, &TaxFigures::tax_year_2026());

    assert_eq!(year(&projection, 2036).expenses, 100_000.0);
}

/// A 50%-survivor pension annuity: full amount for the owner's life, half
/// of it for the survivor's.
#[test]
fn a_survivor_percentage_continues_a_pension_at_the_reduced_rate() {
    let mut plan = household();
    let mut pension = stream("pension", Some("first"), StreamDirection::Income, 60_000.0);
    pension.end = StreamBoundary::AtDeath("first".to_string());
    pension.survivor_percentage = Some(0.5);
    plan.streams = vec![pension];
    let projection = run_deterministic(&plan, &TaxFigures::tax_year_2026());

    assert_eq!(year(&projection, 2034).income, 60_000.0);
    assert_eq!(year(&projection, 2035).income, 30_000.0);
    assert_eq!(year(&projection, 2044).income, 30_000.0);
}

/// The percentage overrides the stream's own end in both directions: a
/// pension left running to the plan end still drops to the survivor share
/// at its owner's death rather than paying full freight to a dead person.
#[test]
fn a_survivor_percentage_stops_the_full_amount_at_the_owners_death() {
    let mut plan = household();
    let mut pension = stream("pension", Some("first"), StreamDirection::Income, 60_000.0);
    pension.end = StreamBoundary::PlanEnd;
    pension.survivor_percentage = Some(0.5);
    plan.streams = vec![pension];
    let projection = run_deterministic(&plan, &TaxFigures::tax_year_2026());

    assert_eq!(year(&projection, 2034).income, 60_000.0);
    assert_eq!(year(&projection, 2035).income, 30_000.0);
}

/// Nobody is left to pay a survivor annuity to when the owner is the last
/// to die, so the continuation must be empty rather than running to the
/// horizon.
#[test]
fn a_survivor_percentage_pays_nothing_when_the_owner_outlives_everyone() {
    let mut plan = household();
    let mut pension = stream("pension", Some("second"), StreamDirection::Income, 60_000.0);
    pension.end = StreamBoundary::AtDeath("second".to_string());
    pension.survivor_percentage = Some(0.5);
    plan.streams = vec![pension];
    let projection = run_deterministic(&plan, &TaxFigures::tax_year_2026());

    assert_eq!(year(&projection, 2044).income, 60_000.0);
    assert_eq!(
        projection
            .snapshots
            .last()
            .expect("periods")
            .period_start
            .year,
        2044
    );
}

/// Plans written before #34 carry neither field and must load — and
/// simulate — exactly as they did.
#[test]
fn plans_without_the_survivor_fields_load_unchanged() {
    let mut plan = household();
    plan.streams = vec![stream(
        "spending",
        None,
        StreamDirection::Expense,
        100_000.0,
    )];
    let mut value = serde_json::to_value(&plan).expect("plan serializes");
    value["assumptions"]
        .as_object_mut()
        .unwrap()
        .remove("survivor_expense_factor");
    for s in value["streams"].as_array_mut().unwrap() {
        s.as_object_mut().unwrap().remove("survivor_percentage");
    }

    let reloaded: Plan = serde_json::from_value(value).expect("pre-#34 plan parses");
    assert_eq!(reloaded.assumptions.survivor_expense_factor, 1.0);
    assert!(reloaded
        .streams
        .iter()
        .all(|s| s.survivor_percentage.is_none()));
    assert_eq!(
        year(
            &run_deterministic(&reloaded, &TaxFigures::tax_year_2026()),
            2036
        )
        .expenses,
        100_000.0,
        "spending is untouched without a factor"
    );
}

// --- Pensions (`StreamKind::Pension`) --------------------------------------
//
// A pension card writes nothing the engine did not already run — an
// `AtDeath` end, a survivor percentage, a `Fixed` COLA — except the kind,
// which moves where that COLA starts counting.

fn assert_close(actual: f64, expected: f64) {
    assert!(
        (actual - expected).abs() < 1e-6,
        "expected {expected}, got {actual}"
    );
}

fn pension(owner: &str, annual: f64) -> CashFlowStream {
    let mut pension = stream("pension", Some(owner), StreamDirection::Income, annual);
    pension.kind = StreamKind::Pension;
    pension
}

/// Single life: nothing is left for anyone once the named person dies.
#[test]
fn a_single_life_pension_stops_at_its_owners_death() {
    let mut plan = household();
    let mut single = pension("first", 60_000.0);
    single.end = StreamBoundary::AtDeath("first".to_string());
    plan.streams = vec![single];
    let projection = run_deterministic(&plan, &TaxFigures::tax_year_2026());

    assert_eq!(year(&projection, 2034).income, 60_000.0);
    assert_eq!(year(&projection, 2035).income, 0.0);
}

/// Joint at 100%: the same check until both have died.
#[test]
fn a_joint_pension_pays_the_same_check_after_the_first_death() {
    let mut plan = household();
    let mut joint = pension("first", 60_000.0);
    joint.survivor_percentage = Some(1.0);
    plan.streams = vec![joint];
    let projection = run_deterministic(&plan, &TaxFigures::tax_year_2026());

    assert_eq!(year(&projection, 2034).income, 60_000.0);
    assert_eq!(year(&projection, 2035).income, 60_000.0);
    assert_eq!(year(&projection, 2044).income, 60_000.0);
}

/// The amount a pension is entered at is its first check: a 2% COLA on a
/// pension starting six years into the plan starts compounding then, not
/// at the plan start.
#[test]
fn a_pension_cola_counts_from_its_first_payment() {
    let mut plan = household();
    let mut future = pension("second", 60_000.0);
    future.start = StreamBoundary::Date(YearMonth {
        year: 2036,
        month: 1,
    });
    future.growth = GrowthRule::Fixed(0.02);
    plan.streams = vec![future];
    let projection = run_deterministic(&plan, &TaxFigures::tax_year_2026());

    assert_eq!(year(&projection, 2035).income, 0.0);
    assert_close(year(&projection, 2036).income, 60_000.0);
    assert_close(year(&projection, 2037).income, 61_200.0);
}

/// The same fields on a general stream keep their plan-start-dollar
/// reading, so no saved plan projects differently.
#[test]
fn a_general_stream_still_compounds_from_the_plan_start() {
    let mut plan = household();
    let mut future = stream("income", Some("second"), StreamDirection::Income, 60_000.0);
    future.start = StreamBoundary::Date(YearMonth {
        year: 2036,
        month: 1,
    });
    future.growth = GrowthRule::Fixed(0.02);
    plan.streams = vec![future];
    let projection = run_deterministic(&plan, &TaxFigures::tax_year_2026());

    assert_close(year(&projection, 2036).income, 60_000.0 * 1.02_f64.powi(6));
}

/// A pension already paying at the plan start has nothing to re-anchor.
#[test]
fn a_pension_in_payment_grows_like_a_general_stream() {
    let mut plan = household();
    let mut paying = pension("second", 60_000.0);
    paying.growth = GrowthRule::Fixed(0.02);
    plan.streams = vec![paying];
    let projection = run_deterministic(&plan, &TaxFigures::tax_year_2026());

    assert_close(year(&projection, 2030).income, 60_000.0);
    assert_close(year(&projection, 2033).income, 60_000.0 * 1.02_f64.powi(3));
}

/// The survivor share keeps the pension's COLA history: it is measured
/// from the pension's first payment, not restarted at the death.
#[test]
fn a_survivor_share_keeps_the_pensions_cola_anchor() {
    let mut plan = household();
    let mut joint = pension("first", 60_000.0);
    joint.start = StreamBoundary::Date(YearMonth {
        year: 2032,
        month: 1,
    });
    joint.growth = GrowthRule::Fixed(0.02);
    joint.survivor_percentage = Some(0.5);
    plan.streams = vec![joint];
    let projection = run_deterministic(&plan, &TaxFigures::tax_year_2026());

    assert_close(year(&projection, 2034).income, 60_000.0 * 1.02_f64.powi(2));
    assert_close(year(&projection, 2035).income, 30_000.0 * 1.02_f64.powi(3));
}

/// An assumed Social Security cut reaches the survivor benefit too: the
/// step-up is still a Social Security stream, so it pays the same reduced
/// share as the benefits it replaced.
#[test]
fn a_social_security_cut_also_reduces_the_survivor_benefit() {
    let mut plan = household();
    plan.social_security = vec![benefit("first", 40_000.0), benefit("second", 25_000.0)];
    plan.assumptions.social_security_reduction = Some(SocialSecurityReduction {
        from: YearMonth {
            year: 2034,
            month: 1,
        },
        payable_fraction: 0.8,
    });
    let projection = run_deterministic(&plan, &TaxFigures::tax_year_2026());

    assert_eq!(year(&projection, 2033).income, 65_000.0);
    assert!((year(&projection, 2034).income - 52_000.0).abs() < 1e-6);
    assert!((year(&projection, 2040).income - 32_000.0).abs() < 1e-6);
}

// --- SSA's widow(er)'s benefit (#171) ---------------------------------------
//
// The survivor's step-up is SSA's widow(er)'s benefit, not the decedent's own
// check. Each fixture below takes full retirement ages from SSA's tables
// (no override), and every expected figure is worked from the cited rule.

/// A benefit on SSA's full-retirement-age table for the owner's birth year.
fn ssa_benefit(owner: &str, pia: f64, claiming_age: u8) -> SocialSecurityBenefit {
    SocialSecurityBenefit {
        full_retirement_age: None,
        claiming_age,
        ..benefit(owner, pia)
    }
}

fn born(year: i32) -> YearMonth {
    YearMonth { year, month: 1 }
}

fn survivor_benefit(projection: &Projection, in_year: i32) -> f64 {
    year(projection, in_year)
        .income_by_stream
        .get("ss-survivor-second")
        .copied()
        .unwrap_or(0.0)
}

/// RIB-LIM (POMS RS 00615.320): a decedent who claimed early leaves the
/// larger of their reduced benefit and 82.5% of PIA. Claimed at 62 on a
/// 67 FRA, theirs was $21,000; the survivor gets $24,750, not $21,000.
#[test]
fn an_early_claimer_leaves_at_least_82_5_percent_of_pia() {
    let mut plan = household();
    plan.people = vec![
        person("first", born(1962), 82),
        person("second", born(1962), 92),
    ];
    plan.social_security = vec![
        ssa_benefit("first", 30_000.0, 62),
        ssa_benefit("second", 12_000.0, 67),
    ];
    let projection = run_deterministic(&plan, &TaxFigures::tax_year_2026());

    assert_close(
        year(&projection, 2043).income_by_stream["ss-ss-first"],
        21_000.0,
    );
    assert_close(survivor_benefit(&projection, 2045), 24_750.0);
}

/// The floor binds only while the reduced benefit is under it. Claimed at
/// 65, 24 months early, the decedent's own $26,000 is already above $24,750
/// and is what the survivor keeps.
#[test]
fn the_rib_lim_floor_does_not_lift_a_benefit_already_above_it() {
    let mut plan = household();
    plan.people = vec![
        person("first", born(1962), 82),
        person("second", born(1962), 92),
    ];
    plan.social_security = vec![
        ssa_benefit("first", 30_000.0, 65),
        ssa_benefit("second", 12_000.0, 67),
    ];
    let projection = run_deterministic(&plan, &TaxFigures::tax_year_2026());

    assert_close(survivor_benefit(&projection, 2045), 26_000.0);
}

/// Delayed credits pass to the widow(er) only for the months the decedent
/// actually earned them, through the death (POMS RS 00615.690, .706). Dying
/// at 68 with a planned claim at 70 leaves 12 months of credit — 108% of
/// PIA — not the 124% the planned claim would have paid.
#[test]
fn delayed_credits_count_only_through_the_death() {
    let mut plan = household();
    plan.people = vec![
        person("first", born(1962), 68),
        person("second", born(1962), 92),
    ];
    plan.social_security = vec![
        ssa_benefit("first", 30_000.0, 70),
        ssa_benefit("second", 12_000.0, 67),
    ];
    let projection = run_deterministic(&plan, &TaxFigures::tax_year_2026());

    assert_close(survivor_benefit(&projection, 2031), 32_400.0);
}

/// A decedent who never claimed took no reduction, so RIB-LIM has nothing
/// to cap: a planned claim at 62 that never happened leaves the full PIA to
/// a survivor who starts at their FRA.
#[test]
fn a_decedent_who_never_claimed_leaves_the_full_pia() {
    let mut plan = household();
    plan.people = vec![
        person("first", born(1969), 61),
        person("second", born(1969), 92),
    ];
    plan.social_security = vec![
        ssa_benefit("first", 30_000.0, 62),
        ssa_benefit("second", 12_000.0, 67),
    ];
    let projection = run_deterministic(&plan, &TaxFigures::tax_year_2026());

    // `second` claims at 67, in 2036 — their survivor FRA — so no reduction.
    assert_close(survivor_benefit(&projection, 2035), 0.0);
    assert_close(survivor_benefit(&projection, 2037), 30_000.0);
}

/// A widow(er)'s benefit taken before survivor FRA is reduced by 28.5% at
/// 60, spread over the months from 60 to that FRA (SSA Handbook §724).
/// Widowed at 64 with a survivor FRA of 67: 36 of 84 months early.
#[test]
fn a_survivor_benefit_taken_before_survivor_fra_is_reduced() {
    let mut plan = household();
    plan.people = vec![
        person("first", born(1964), 66),
        person("second", born(1966), 92),
    ];
    plan.social_security = vec![
        ssa_benefit("first", 30_000.0, 67),
        ssa_benefit("second", 12_000.0, 62),
    ];
    let projection = run_deterministic(&plan, &TaxFigures::tax_year_2026());

    assert_close(
        survivor_benefit(&projection, 2031),
        30_000.0 * (1.0 - 0.285 * 36.0 / 84.0),
    );
}

/// With no benefit of their own, a survivor widowed before 60 draws nothing
/// until 60, and then the fully reduced 71.5% — not the decedent's whole
/// check from the death, as before #171.
#[test]
fn a_survivor_with_no_benefit_waits_until_60() {
    let mut plan = household();
    plan.people = vec![
        person("first", born(1962), 68),
        person("second", born(1973), 92),
    ];
    plan.social_security = vec![ssa_benefit("first", 30_000.0, 67)];
    let projection = run_deterministic(&plan, &TaxFigures::tax_year_2026());

    for widowed in 2030..=2032 {
        assert_eq!(year(&projection, widowed).income, 0.0, "{widowed}");
    }
    assert_close(survivor_benefit(&projection, 2033), 21_450.0);
}

// --- Several entries for one person (#225) ----------------------------------
//
// One person has one earnings record, so their entries are read as parts of
// it: they add up, on both sides of the larger-of comparison.

/// `plan`'s `index`th Social Security entry cut into two halves.
fn halved(plan: &Plan, index: usize) -> Plan {
    let mut split = plan.clone();
    split.social_security[index].benefit_at_fra /= 2.0;
    let mut other = split.social_security[index].clone();
    other.id = format!("{}-other-half", other.id);
    split.social_security.push(other);
    split
}

/// All the survivor's Social Security in a year, however many streams pay it.
fn survivor_income(projection: &Projection, in_year: i32) -> f64 {
    year(projection, in_year)
        .income_by_stream
        .iter()
        .filter(|(id, _)| id.starts_with("ss-survivor-second"))
        .map(|(_, amount)| amount)
        .sum()
}

fn projected(plan: &Plan) -> Projection {
    run_deterministic(plan, &TaxFigures::tax_year_2026())
}

/// The issue's own case: $42,000 and $20,000, with the $42,000 typed whole
/// or as two entries of $21,000. The survivor drew $42,000 or $21,000.
#[test]
fn a_benefit_in_two_halves_pays_the_survivor_the_same() {
    for larger in ["first", "second"] {
        let smaller = if larger == "first" { "second" } else { "first" };
        let mut whole = household();
        whole.social_security = vec![benefit(larger, 42_000.0), benefit(smaller, 20_000.0)];
        let split = projected(&halved(&whole, 0));
        assert_eq!(year(&split, 2034).income, 62_000.0, "{larger}, both alive");
        assert_eq!(year(&split, 2035).income, 42_000.0, "{larger}, widowed");
        assert_eq!(year(&split, 2044).income, 42_000.0, "{larger}, last year");
    }
}

/// The same over every way the survivor rules branch: claimed early, late or
/// never, a survivor widowed young, a rate of its own, an assumed cut, and
/// either order of entry. Half and half is exact in floating point, so the
/// survivor's benefit agrees to the last bit. A household total before the
/// death is the same terms added in another order.
#[test]
fn halving_any_entry_changes_nothing_a_household_is_paid() {
    for deceased_age in [61, 66, 68, 69, 82] {
        for deceased_claim in [62, 65, 67, 70] {
            for survivor_claim in [62, 67, 70] {
                for (first_pia, second_pia) in [(30_000.0, 12_000.0), (12_000.0, 30_000.0)] {
                    let mut whole = household();
                    whole.people = vec![
                        person("first", born(1964), deceased_age),
                        person("second", born(1966), 92),
                    ];
                    whole.social_security = vec![
                        ssa_benefit("first", first_pia, deceased_claim),
                        ssa_benefit("second", second_pia, survivor_claim),
                    ];
                    whole.social_security[0].cola_override = Some(0.013);
                    whole.assumptions.social_security_cola = 0.02;
                    whole.assumptions.social_security_reduction = Some(SocialSecurityReduction {
                        from: YearMonth::new(2040, 5),
                        payable_fraction: 0.77,
                    });
                    let expected = projected(&whole);
                    let mut reversed = halved(&halved(&whole, 0), 1);
                    reversed.social_security.reverse();
                    for split in [
                        halved(&whole, 0),
                        halved(&whole, 1),
                        halved(&halved(&whole, 0), 1),
                        reversed,
                    ] {
                        let actual = projected(&split);
                        for (a, e) in actual.snapshots.iter().zip(&expected.snapshots) {
                            let case = format!(
                                "death at {deceased_age}, claims {deceased_claim}/\
                                 {survivor_claim}, {}",
                                e.period_start
                            );
                            assert_eq!(
                                a.income_by_stream.get("ss-survivor-second"),
                                e.income_by_stream.get("ss-survivor-second"),
                                "{case}"
                            );
                            let apart = (a.income - e.income).abs();
                            assert!(apart <= 1e-12 * e.income, "{case}: {apart} apart");
                        }
                    }
                }
            }
        }
    }
}

/// The survivor's own entries each start at their own claiming month, and
/// the comparison is made again when one does. `second` is widowed at 65
/// with $10,000 already claimed at 62 and $20,000 to come at 70. Until then
/// the widow(er)'s benefit is the larger; from 70 their own $30,000 is.
#[test]
fn an_entry_claimed_after_the_death_still_starts_and_can_overtake() {
    let mut plan = household();
    plan.people = vec![
        person("first", born(1960), 75),
        person("second", born(1970), 85),
    ];
    let fra = |years| Some(FullRetirementAge::new(years, 0));
    let mut early = ssa_benefit("second", 10_000.0, 62);
    early.id = "early".to_string();
    early.full_retirement_age = fra(62);
    let mut late = benefit("second", 20_000.0);
    late.id = "late".to_string();
    plan.social_security = vec![benefit("first", 24_000.0), late, early];
    let projection = projected(&plan);

    assert_eq!(year(&projection, 2034).income, 34_000.0, "both alive");
    // Widowed at 65, 24 of 84 months before a survivor FRA of 67.
    let widow = 24_000.0 * (1.0 - 0.285 * 24.0 / 84.0);
    for y in 2035..2040 {
        assert_close(year(&projection, y).income, widow);
    }
    for y in 2040..2055 {
        assert_eq!(year(&projection, y).income, 30_000.0, "{y}");
    }
}

/// The same plan with a larger record on the other side: the later entry
/// starts, the total is still under the widow(er)'s benefit, and nothing
/// changes. The two are never paid together.
#[test]
fn a_later_entry_that_does_not_overtake_changes_nothing() {
    let mut plan = household();
    plan.people = vec![
        person("first", born(1960), 75),
        person("second", born(1970), 85),
    ];
    let mut early = ssa_benefit("second", 10_000.0, 62);
    early.id = "early".to_string();
    plan.social_security = vec![
        benefit("first", 60_000.0),
        early,
        benefit("second", 20_000.0),
    ];
    let projection = projected(&plan);
    let widow = 60_000.0 * (1.0 - 0.285 * 24.0 / 84.0);
    for y in 2035..2055 {
        assert_close(year(&projection, y).income, widow);
    }
}

/// Both of the survivor's entries still to come at the death. The survivor's
/// benefit starts with the first of them, as it does for a single entry, and
/// the widow(er)'s benefit is reduced for that month and no other.
#[test]
fn the_survivors_benefit_starts_with_their_first_claim() {
    let mut plan = household();
    plan.people = vec![
        person("first", born(1962), 70),
        person("second", born(1973), 92),
    ];
    plan.social_security = vec![
        ssa_benefit("first", 30_000.0, 67),
        SocialSecurityBenefit {
            id: "late".to_string(),
            ..ssa_benefit("second", 8_000.0, 70)
        },
        ssa_benefit("second", 6_000.0, 63),
    ];
    let projection = projected(&plan);
    // Widowed in 2032 at 59; 63 in 2036, 48 of 84 months before 67.
    assert_eq!(survivor_income(&projection, 2035), 0.0);
    let widow = 30_000.0 * (1.0 - 0.285 * 48.0 / 84.0);
    for y in [2036, 2043, 2050] {
        assert_close(survivor_income(&projection, y), widow);
    }
}

/// The deceased's entries claimed at different ages. RIB-LIM compares what
/// they were being paid with 82.5% of their PIA (20 CFR 404.338(c)), and
/// both are totals: $20,000 claimed at 62 paid $14,000, and with $20,000
/// claimed at 67 beside it they drew $34,000, over the $33,000 floor. The
/// floor applied to the first entry alone would leave $36,500, more than
/// they ever received.
#[test]
fn the_rib_lim_floor_applies_once_to_the_deceaseds_total() {
    let mut plan = household();
    plan.people = vec![
        person("first", born(1962), 82),
        person("second", born(1962), 92),
    ];
    let mut later = ssa_benefit("first", 20_000.0, 67);
    later.id = "later".to_string();
    plan.social_security = vec![
        ssa_benefit("first", 20_000.0, 62),
        later,
        ssa_benefit("second", 12_000.0, 67),
    ];
    let projection = projected(&plan);
    assert_close(
        year(&projection, 2043).income,
        14_000.0 + 20_000.0 + 12_000.0,
    );
    assert_close(survivor_income(&projection, 2045), 34_000.0);

    // Claimed at 63 instead, the later half paid $15,000. The $29,000 total
    // is under the floor, so the floor is what is left: 82.5% of $40,000.
    plan.social_security[1].claiming_age = 63;
    assert_close(survivor_income(&projected(&plan), 2045), 33_000.0);
}

/// An entry the deceased never claimed leaves its PIA and the credits it had
/// earned, and is outside RIB-LIM, which limits only what was claimed early.
/// Dying at 69: $10,000 claimed at 62 leaves its 82.5%, and $30,000 planned
/// for 70 leaves 24 months of credit, 116%.
#[test]
fn an_unclaimed_entry_keeps_its_credits_beside_an_early_one() {
    let mut plan = household();
    plan.people = vec![
        person("first", born(1962), 69),
        person("second", born(1960), 92),
    ];
    let mut late = ssa_benefit("first", 30_000.0, 70);
    late.id = "late".to_string();
    plan.social_security = vec![ssa_benefit("first", 10_000.0, 62), late];
    let projection = projected(&plan);
    assert_close(survivor_income(&projection, 2032), 8_250.0 + 34_800.0);
}

/// The reduction for a survivor widowed young comes off the total once, and
/// before RIB-LIM. Two entries of $15,000 claimed at 62 leave a survivor
/// starting at 60 the 71.5% of $30,000 that one entry does.
#[test]
fn the_age_reduction_applies_once_to_the_deceaseds_total() {
    let mut plan = household();
    plan.people = vec![
        person("first", born(1962), 68),
        person("second", born(1973), 92),
    ];
    plan.social_security = vec![ssa_benefit("first", 30_000.0, 62)];
    let projection = projected(&halved(&plan, 0));
    assert_eq!(year(&projection, 2032).income, 0.0);
    assert_close(survivor_income(&projection, 2033), 21_450.0);
}

/// Entries with different cost-of-living rates each keep their own across
/// the death; no blended rate stands in for them. The sides are compared in
/// today's dollars, as they are for single entries.
#[test]
fn each_entry_keeps_its_own_cola_after_the_death() {
    for owner in ["first", "second"] {
        let mut plan = household();
        let mut fixed = benefit(owner, 18_000.0);
        fixed.id = "fixed".to_string();
        fixed.cola_override = Some(0.0);
        plan.social_security = vec![fixed, benefit(owner, 24_000.0)];
        plan.assumptions.social_security_cola = 0.03;
        let projection = projected(&plan);
        for y in [2034, 2035, 2039, 2044] {
            assert_close(
                year(&projection, y).income,
                18_000.0 + 24_000.0 * 1.03f64.powi(y - 2030),
            );
        }
    }
}

/// The assumed cut falls on every part of a survivor's benefit, once. The
/// switch to their own entries in 2040 comes after it.
#[test]
fn an_assumed_cut_applies_once_to_every_entry() {
    let mut plan = household();
    plan.people = vec![
        person("first", born(1960), 75),
        person("second", born(1970), 85),
    ];
    let entry = |id: &str, owner: &str, annual, claim, cola| SocialSecurityBenefit {
        id: id.to_string(),
        cola_override: cola,
        ..ssa_benefit(owner, annual, claim)
    };
    plan.social_security = vec![
        entry("a", "first", 20_000.0, 62, None),
        entry("b", "first", 9_000.0, 70, Some(0.01)),
        entry("c", "second", 14_000.0, 62, Some(0.02)),
        entry("d", "second", 21_000.0, 70, None),
    ];
    let whole = projected(&plan);
    plan.assumptions.social_security_reduction = Some(SocialSecurityReduction {
        from: YearMonth::new(2037, 7),
        payable_fraction: 0.8,
    });
    let cut = projected(&plan);
    for s in &whole.snapshots {
        let share = match s.period_start.year {
            ..=2036 => 1.0,
            2037 => 0.9,
            _ => 0.8,
        };
        let y = s.period_start.year;
        assert_close(year(&cut, y).income, s.income * share);
        assert!(s.income > 0.0, "{y}");
    }
}

/// Every stream the run reports has an id of its own, so a view that keys on
/// it neither merges two nor counts one twice, and the parts of a survivor's
/// benefit sum to the household's income.
#[test]
fn a_survivors_streams_have_distinct_ids() {
    let mut plan = household();
    let mut fixed = benefit("first", 18_000.0);
    fixed.id = "fixed".to_string();
    fixed.cola_override = Some(0.01);
    plan.social_security = vec![fixed, benefit("first", 24_000.0)];
    let projection = projected(&plan);
    let mut ids: Vec<_> = projection.streams.iter().map(|s| &s.id).collect();
    let listed = ids.len();
    ids.sort();
    ids.dedup();
    assert_eq!(ids.len(), listed);
    assert_eq!(
        ids.iter()
            .filter(|id| id.starts_with("ss-survivor"))
            .count(),
        2
    );
    let after = year(&projection, 2040);
    assert_close(survivor_income(&projection, 2040), after.income);
}
