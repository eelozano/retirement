//! Social Security under a replayed price level (#229).
//!
//! A cost-of-living adjustment follows prices, so a replay has to pay it
//! from the era's inflation rather than from the plan's typed rate. What the
//! typed rate still says is how far the benefit lags (or beats) prices, and
//! that carries over: in today's dollars a benefit is worth the same in
//! every start year as it is in the projection.

use engine::model::{
    Assumptions, CashFlowStream, FilingStatus, GrowthRule, PeriodLength, Person, Plan, PriceLevel,
    PricePath, SimConfig, SocialSecurityBenefit, SocialSecurityReduction, StateTaxProfile,
    StrategyRates, StreamBoundary, StreamDirection, StreamKind, TaxFigures, YearMonth,
    SCHEMA_VERSION,
};
use engine::sim::PeriodSnapshot;
use engine::strategies::FixedReturns;
use engine::{run_backtest_cohort, run_deterministic, run_with, Projection};

/// Uneven inflation, two deflation years in a row included.
const RATES: [f64; 12] = [
    0.031, 0.112, 0.135, -0.066, -0.093, 0.0, 0.091, 0.018, 0.145, 0.025, 0.004, 0.064,
];
const INFLATION: f64 = 0.03;

const JANUARY: YearMonth = YearMonth {
    year: 2026,
    month: 1,
};
const SEPTEMBER: YearMonth = YearMonth {
    year: 2026,
    month: 9,
};

fn person(id: &str, birth: YearMonth, life_expectancy_age: u8) -> Person {
    Person {
        id: id.to_string(),
        name: id.to_string(),
        birth,
        retirement: YearMonth::new(2020, 1),
        life_expectancy_age,
    }
}

fn benefit(owner: &str, at_fra: f64, claiming_age: u8) -> SocialSecurityBenefit {
    SocialSecurityBenefit {
        id: owner.to_string(),
        owner: owner.to_string(),
        benefit_at_fra: at_fra,
        full_retirement_age: None,
        claiming_age,
        cola_override: None,
    }
}

/// Two people whose benefits start in different ways. `older` claimed early,
/// at 62 in 2020, and is being paid when the plan starts; they die in June
/// 2033, inside the path. `younger` claims late, at 70 in April 2031, and
/// outlives the path. The larger record is `older`'s, so the death steps the
/// survivor up onto a widow(er)'s benefit.
fn couple(start: YearMonth, cola: f64) -> Plan {
    Plan {
        id: "replay-ss".to_string(),
        schema_version: SCHEMA_VERSION,
        name: "replay-ss".to_string(),
        sample: false,
        people: vec![
            person("older", YearMonth::new(1958, 6), 75),
            person("younger", YearMonth::new(1961, 4), 85),
        ],
        accounts: vec![],
        streams: vec![],
        social_security: vec![
            benefit("older", 40_000.0, 62),
            benefit("younger", 18_000.0, 70),
        ],
        assumptions: Assumptions {
            inflation: INFLATION,
            strategy_returns: Default::default(),
            filing_status: FilingStatus::MarriedFilingJointly,
            state_tax: StateTaxProfile::none(),
            plan_end_age: 85,
            sweep_surplus_from: None,
            survivor_expense_factor: 1.0,
            social_security_cola: cola,
            social_security_reduction: None,
            strategy_volatility: Default::default(),
            reinvest_into: None,
            drawdown: Default::default(),
            dividend_yield: 0.0,
        },
        sim_config: SimConfig {
            start,
            period: PeriodLength::Year,
            display_real_dollars: true,
        },
    }
}

/// The plan under `RATES`, then its own inflation past them.
fn replayed(plan: &Plan) -> Projection {
    let prices = PriceLevel::Path(PricePath::new(
        plan.sim_config.start,
        RATES.to_vec(),
        plan.assumptions.inflation,
    ));
    let returns = FixedReturns::new(&StrategyRates::default(), 12);
    run_with(plan, &TaxFigures::tax_year_2026(), &prices, &returns, 0)
}

fn projected(plan: &Plan) -> Projection {
    run_deterministic(plan, &TaxFigures::tax_year_2026())
}

/// One stream's income in today's dollars, zero in a year it does not pay.
fn real(snapshot: &PeriodSnapshot, stream: &str) -> f64 {
    snapshot
        .income_by_stream
        .get(stream)
        .map_or(0.0, |amount| amount / snapshot.deflator)
}

fn in_year(projection: &Projection, year: i32) -> &PeriodSnapshot {
    projection
        .snapshots
        .iter()
        .find(|s| s.period_start.year == year)
        .unwrap_or_else(|| panic!("a period for {year}"))
}

fn assert_close(actual: f64, expected: f64, label: &str) {
    assert!(
        (actual - expected).abs() <= 1e-9 * expected.abs().max(1.0),
        "{label}: expected {expected}, got {actual}"
    );
}

const OLDER: &str = "ss-older";
const YOUNGER: &str = "ss-younger";
const SURVIVOR: &str = "ss-survivor-younger";

/// The acceptance case: a rate equal to the inflation assumption buys the
/// same every year, whatever prices do. Each amount is worked by hand from
/// SSA's rules, so this also pins that nothing is indexed twice or from the
/// month it starts.
///
/// - `older`, born June 1958, has an FRA of 66y8m and claimed at 62, 56
///   months early: 36 × 5/9% + 20 × 5/12% = 28⅓% off $40,000.
/// - `younger`, born April 1961, has an FRA of 67 and claims at 70, 36
///   months late: 24% on $18,000. First paid April 2031, nine months of it.
/// - From June 2033 the survivor, 72 and past survivor FRA, draws the larger
///   of that and `older`'s record: RIB-LIM holds it to 82.5% of $40,000.
#[test]
fn a_matching_rate_stays_flat_in_todays_dollars_before_and_after_the_first_death() {
    let older = 40_000.0 * (1.0 - 0.2 - 20.0 * 5.0 / 1200.0);
    let younger = 18_000.0 * 1.24;
    let survivor = 0.825 * 40_000.0;

    for start in [JANUARY, SEPTEMBER] {
        let run = replayed(&couple(start, INFLATION));
        for (year, stream, expected) in [
            // The plan's first period: a stub in the September plan.
            (2026, OLDER, older * (13 - start.month) as f64 / 12.0),
            (2027, OLDER, older),
            (2028, OLDER, older),
            (2029, OLDER, older),
            (2032, OLDER, older),
            (2033, OLDER, older * 5.0 / 12.0),
            (2034, OLDER, 0.0),
            (2030, YOUNGER, 0.0),
            (2031, YOUNGER, younger * 9.0 / 12.0),
            (2032, YOUNGER, younger),
            (2033, YOUNGER, younger * 5.0 / 12.0),
            (2034, YOUNGER, 0.0),
            (2032, SURVIVOR, 0.0),
            (2033, SURVIVOR, survivor * 7.0 / 12.0),
            (2034, SURVIVOR, survivor),
            (2037, SURVIVOR, survivor),
            // Past the path, where the plan's own inflation takes over.
            (2042, SURVIVOR, survivor),
        ] {
            assert_close(
                real(in_year(&run, year), stream),
                expected,
                &format!("{start} start, {year} {stream}"),
            );
        }
    }
}

/// Benefits fall in dollars when prices fall. The statutory floor of zero
/// is not modelled (#178).
#[test]
fn deflation_cuts_the_check() {
    let run = replayed(&couple(JANUARY, INFLATION));
    let paid = |year| in_year(&run, year).income_by_stream[OLDER];
    assert_close(paid(2030), paid(2029) * (1.0 - 0.066), "2029's deflation");
}

/// A typed gap is kept. 2.5% against 3% inflation loses 1.025/1.03 of its
/// buying power a year, in a replay as in the projection, and counted from
/// the plan's start however the benefit begins.
#[test]
fn a_rate_below_inflation_lags_a_replay_by_the_same_gap() {
    let matching = couple(SEPTEMBER, INFLATION);
    let lagging = couple(SEPTEMBER, 0.025);
    let mut override_only = couple(SEPTEMBER, INFLATION);
    for ss in &mut override_only.social_security {
        ss.cola_override = Some(0.025);
    }
    // At a rate equal to inflation the projection is flat in today's dollars,
    // and it does not go through the replay at all.
    let flat = projected(&matching);
    for plan in [&lagging, &override_only] {
        let run = replayed(plan);
        for (s, f) in run.snapshots.iter().zip(&flat.snapshots) {
            // The stub is four months; every later period starts a January.
            let years = match s.period_start.year - SEPTEMBER.year {
                0 => 0.0,
                n => n as f64 - 1.0 + 4.0 / 12.0,
            };
            let lag = (1.025f64 / 1.03).powf(years);
            for stream in [OLDER, YOUNGER, SURVIVOR] {
                assert_close(
                    real(s, stream),
                    real(f, stream) * lag,
                    &format!("{} {stream}", s.period_start),
                );
            }
        }
    }
}

/// The two halves together, over every way a benefit can start: in today's
/// dollars a replay pays exactly what the projection does. The override is
/// on the record the survivor steps up to, so the gap that carries across
/// the death is that benefit's own. The assumed cut is there to be applied
/// once: twice, or not at all, and the two runs part.
#[test]
fn a_replay_pays_what_the_projection_does_in_todays_dollars() {
    for start in [JANUARY, SEPTEMBER] {
        for claiming_age in [62, 66, 67, 70] {
            for cola in [0.0, 0.025, INFLATION, 0.04] {
                let mut plan = couple(start, cola);
                plan.social_security[1].claiming_age = claiming_age;
                plan.social_security[0].cola_override = Some(0.021);
                plan.assumptions.social_security_reduction = Some(SocialSecurityReduction {
                    from: YearMonth::new(2032, 10),
                    payable_fraction: 0.77,
                });
                let projection = projected(&plan);
                let replay = replayed(&plan);
                for (p, r) in projection.snapshots.iter().zip(&replay.snapshots) {
                    for stream in [OLDER, YOUNGER, SURVIVOR] {
                        assert_close(
                            real(r, stream),
                            real(p, stream),
                            &format!(
                                "{start} start, claim {claiming_age}, {cola}: {} {stream}",
                                p.period_start
                            ),
                        );
                    }
                }
            }
        }
    }
}

/// The assumed cut on its own, by hand: 77% of a flat benefit, from its
/// month on, once.
#[test]
fn the_assumed_cut_applies_once_on_top() {
    let mut plan = couple(JANUARY, INFLATION);
    let whole = replayed(&plan);
    plan.assumptions.social_security_reduction = Some(SocialSecurityReduction {
        from: YearMonth::new(2032, 10),
        payable_fraction: 0.77,
    });
    let cut = replayed(&plan);
    for (year, stream, share) in [
        (2031, OLDER, 1.0),
        (2032, OLDER, 0.75 + 0.25 * 0.77),
        (2033, OLDER, 0.77),
        (2034, SURVIVOR, 0.77),
        (2037, SURVIVOR, 0.77),
    ] {
        assert_close(
            real(in_year(&cut, year), stream),
            real(in_year(&whole, year), stream) * share,
            &format!("{year} {stream}"),
        );
    }
}

/// A run at the plan's one inflation rate computes the check exactly as it
/// always has: the typed rate, compounded from the plan's start. Equal to
/// the last bit, not merely close.
#[test]
fn at_the_plans_own_inflation_the_typed_rate_is_used_as_is() {
    for (start, stub) in [(JANUARY, 1.0), (SEPTEMBER, 4.0 / 12.0)] {
        let mut plan = couple(start, 0.0247);
        // Unlike any rate a formula through inflation gives back exactly.
        plan.assumptions.inflation = 0.0271;
        let amount = plan.social_security[0].annual_benefit(&plan.people[0]);
        for (n, s) in projected(&plan).snapshots.iter().take(7).enumerate() {
            let (years, fraction) = match n {
                0 => (0.0, stub),
                n => (
                    start.months_until(YearMonth::new(2026 + n as i32, 1)) as f64 / 12.0,
                    1.0,
                ),
            };
            assert_eq!(
                s.income_by_stream[OLDER],
                amount * 1.0247f64.powf(years) * fraction,
                "{start} start, period {n}"
            );
        }
    }
}

/// A pension's cost-of-living rate is a contract's, not the era's: it stays
/// the typed rate through a replay.
#[test]
fn a_pension_keeps_its_typed_rate() {
    let mut plan = couple(JANUARY, INFLATION);
    plan.streams = vec![CashFlowStream {
        id: "pension".to_string(),
        name: "Pension".to_string(),
        owner: Some("younger".to_string()),
        direction: StreamDirection::Income,
        annual_amount: 12_000.0,
        start: StreamBoundary::PlanStart,
        end: StreamBoundary::PlanEnd,
        growth: GrowthRule::Fixed(0.03),
        survivor_percentage: None,
        kind: StreamKind::Pension,
    }];
    // Every whole year of it, through the path and past its end.
    for (n, s) in replayed(&plan).snapshots.iter().take(20).enumerate() {
        assert_close(
            s.income_by_stream["pension"],
            12_000.0 * 1.03f64.powi(n as i32),
            &format!("{}", s.period_start),
        );
    }
}

/// The same through the backtest itself, in the years prices moved most: the
/// deflation after 1920, the war and after, and the 1970s.
#[test]
fn every_start_year_pays_the_same_real_benefit() {
    let figures = TaxFigures::tax_year_2026();
    let plan = couple(SEPTEMBER, 0.025);
    let projection = projected(&plan);
    for start_year in [1919, 1940, 1966] {
        let cohort = run_backtest_cohort(&plan, &figures, start_year).expect("in history");
        for (p, r) in projection
            .snapshots
            .iter()
            .zip(&cohort.projection.snapshots)
        {
            for stream in [OLDER, YOUNGER, SURVIVOR] {
                assert_close(
                    real(r, stream),
                    real(p, stream),
                    &format!("from {start_year}, {} {stream}", p.period_start),
                );
            }
        }
    }
}

/// All of a household's Social Security in a period, in today's dollars.
fn real_benefits(snapshot: &PeriodSnapshot) -> f64 {
    let paid = snapshot.income_by_stream.iter();
    paid.filter(|(id, _)| id.starts_with("ss-"))
        .map(|(_, amount)| amount / snapshot.deflator)
        .sum()
}

/// A survivor with several entries (#225), in a replay. `younger` holds one
/// claimed at 62 and one at 70, `older` one at the plan's rate and one with
/// its own, and `older` dies in 2027, before the later claim. The survivor
/// draws `older`'s two parts from then and their own two from April 2031.
///
/// Each part follows the era's prices with its own gap, so in today's
/// dollars the replay pays what the projection does. The first lines pin
/// that both sides of the switch are really reached.
#[test]
fn a_survivor_with_two_entries_follows_the_era() {
    for start in [JANUARY, SEPTEMBER] {
        let mut plan = couple(start, 0.025);
        plan.people[0].life_expectancy_age = 69;
        plan.social_security = vec![
            benefit("older", 20_000.0, 66),
            SocialSecurityBenefit {
                id: "older-own-rate".to_string(),
                cola_override: Some(0.01),
                ..benefit("older", 9_000.0, 68)
            },
            SocialSecurityBenefit {
                id: "younger-late".to_string(),
                ..benefit("younger", 24_000.0, 70)
            },
            SocialSecurityBenefit {
                cola_override: Some(INFLATION),
                ..benefit("younger", 10_000.0, 62)
            },
        ];
        let projection = projected(&plan);
        let parts = |year| {
            let paid = &in_year(&projection, year).income_by_stream;
            let ids = paid.keys().filter(|id| id.starts_with(SURVIVOR));
            ids.cloned().collect::<Vec<_>>()
        };
        assert_eq!(parts(2029), [SURVIVOR, "ss-survivor-younger-2"]);
        assert_eq!(
            parts(2032),
            ["ss-survivor-younger-3", "ss-survivor-younger-4"]
        );

        // By hand, for a rate that matches inflation: $10,000 claimed 60
        // months before a full retirement age of 67 is $7,000, whole again
        // from January 2032 and flat in today's dollars. The other three
        // keep the gap to inflation they were typed with.
        let replay = replayed(&plan);
        let own = in_year(&replay, 2032).income_by_stream["ss-survivor-younger-4"];
        assert_close(own / in_year(&replay, 2032).deflator, 7_000.0, "own, early");

        plan.assumptions.social_security_reduction = Some(SocialSecurityReduction {
            from: YearMonth::new(2030, 7),
            payable_fraction: 0.77,
        });
        let cut = replayed(&plan);
        for ((p, r), c) in projection
            .snapshots
            .iter()
            .zip(&replay.snapshots)
            .zip(&cut.snapshots)
        {
            let label = format!("{start} start, {}", p.period_start);
            assert_close(real_benefits(r), real_benefits(p), &label);
            // The assumed cut, once on every part of it.
            let share = match p.period_start.year {
                ..=2029 => 1.0,
                2030 => (1.0 + 0.77) / 2.0,
                _ => 0.77,
            };
            assert_close(real_benefits(c), real_benefits(p) * share, &label);
        }
    }
}
