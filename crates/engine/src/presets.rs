//! Default assumptions, portfolio presets, and the seed plan. Defaults live
//! here (in Rust) so the frontend fetches them instead of duplicating them.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::model::{
    Account, AccountKind, AllocationRef, Assumptions, ByFilingStatus, CashFlowStream, Contribution,
    ContributionRule, FilingStatus, GrowthRule, PeriodLength, Person, Plan, PlanType, SimConfig,
    SocialSecurityBenefit, StateCode, StateTaxProfile, StrategyRates, StreamBoundary,
    StreamDirection, StreamKind, TaxFigures, YearMonth, SCHEMA_VERSION,
};
use crate::state_tax_data::state_tax_presets;

/// A contribution limit indexed from its published figure: the increase since
/// publication rounds down to a statutory step — $500 for the deferral, IRA,
/// and employer catch-up limits, $100 for the IRA catch-up — and is added to
/// the figure. Modelling the rounding matters because it is what makes a
/// limit sit still for a few years and then step — smooth exponential growth
/// would drift away from the real schedule. `factor` is how much prices rose
/// since the figure was published (`PriceLevel::over_calendar_years`).
///
/// It is the increase that rounds, never the figure (IRC 414(v)(2)(C)(i),
/// #303): the 60–63 catch-up is $11,250, which is not on the $500 step. For a
/// figure that is on its step the two come to the same.
pub(crate) fn index_to(base: f64, increment: f64, factor: f64) -> f64 {
    let off_step = base % increment;
    ((base * factor - off_step) / increment).floor() * increment + off_step
}

/// Age at which required minimum distributions begin, for someone born in
/// `birth_year`. SECURE 2.0 (IRC 401(a)(9)(C)(v)): 73 for people born 1951
/// through 1959, 75 for 1960 and later.
///
/// Anyone born 1950 or earlier reached their required beginning date under
/// the older rules — 70½ or 72 depending on the year — and is already
/// distributing before any projection this app can start. 72 is returned for
/// them because the only question a projection starting today can ask is
/// "are they past it", and for that cohort the answer is yes either way.
///
/// **Not inflation-indexed**, and neither is [`uniform_lifetime_divisor`].
/// Everything else statutory in this module is a dollar amount that runs
/// through `index_to`; these two are an age and a mortality divisor, fixed
/// until Congress or the IRS changes them.
pub fn rmd_age(birth_year: i32) -> i32 {
    match birth_year {
        ..=1950 => 72,
        1951..=1959 => 73,
        _ => 75,
    }
}

/// First age in [`UNIFORM_LIFETIME_DIVISORS`].
pub const UNIFORM_LIFETIME_FIRST_AGE: i32 = 72;

/// IRS Uniform Lifetime Table, Treas. Reg. 1.401(a)(9)-9(c), as reissued
/// effective 2022 — divisors for ages 72 through 120, in order. Age 120 is
/// the table's "120 and older" row.
///
/// The table starts at 72 because that is the earliest required beginning
/// age any living cohort has (see [`rmd_age`]); the published table's
/// younger rows only apply to beneficiaries, which this engine does not
/// model.
pub const UNIFORM_LIFETIME_DIVISORS: [f64; 49] = [
    27.4, 26.5, 25.5, 24.6, 23.7, 22.9, 22.0, 21.1, 20.2, 19.4, // 72-81
    18.5, 17.7, 16.8, 16.0, 15.2, 14.4, 13.7, 12.9, 12.2, 11.5, // 82-91
    10.8, 10.1, 9.5, 8.9, 8.4, 7.8, 7.3, 6.8, 6.4, 6.0, // 92-101
    5.6, 5.2, 4.9, 4.6, 4.3, 4.1, 3.9, 3.7, 3.5, 3.4, // 102-111
    3.3, 3.1, 3.0, 2.9, 2.8, 2.7, 2.5, 2.3, 2.0, // 112-120
];

/// Uniform Lifetime divisor for someone attaining `age` during the
/// distribution year: divide the prior year-end balance by it to get that
/// year's required minimum.
///
/// `None` below the table's first age — the caller has no distribution to
/// compute there. Ages past the last row take the "120 and older" divisor,
/// which is what the table itself says to do.
pub fn uniform_lifetime_divisor(age: i32) -> Option<f64> {
    if age < UNIFORM_LIFETIME_FIRST_AGE {
        return None;
    }
    let idx = (age - UNIFORM_LIFETIME_FIRST_AGE) as usize;
    Some(UNIFORM_LIFETIME_DIVISORS[idx.min(UNIFORM_LIFETIME_DIVISORS.len() - 1)])
}

/// What picking a state fills `Assumptions::state_tax` in from: a schedule
/// for each filing status, and what the app should say about it.
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[ts(export)]
pub struct StateTaxPreset {
    pub profile: ByFilingStatus<StateTaxProfile>,
    /// The tax year the figures were read from the state's own publication
    /// for. `None` is a state nobody has checked: approximate single-filer
    /// figures, the same for both filing statuses.
    pub checked_tax_year: Option<i32>,
    /// Anything a user of this state's figures should know, as a sentence to
    /// show beside the picker.
    pub note: Option<String>,
}

/// Bundle the frontend fetches once at startup.
#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[ts(export)]
pub struct Presets {
    pub default_assumptions: Assumptions,
    /// The yearly tax figures and the tax year they are for. The engine's
    /// `presets()` carries the built-in set; the app passes the user's
    /// `tax-figures.yaml` to `presets_for`, so the frontend shows the
    /// figures actually in use and never hardcodes a statutory figure of its
    /// own.
    pub tax_figures: TaxFigures,
    /// Prefill for each state's income tax, keyed by `StateCode`. Picking a
    /// state in the UI copies the schedule for the plan's filing status into
    /// `Assumptions.state_tax`; the plan then owns an editable copy — this
    /// map is never consulted again at simulate time.
    pub state_tax_presets: BTreeMap<StateCode, StateTaxPreset>,
    /// Each strategy's stock share — `strategy_stock_share`.
    pub strategy_stock_share: StrategyRates,
}

/// Nominal expected annual return for each strategy, seeding
/// `Assumptions::strategy_returns` for a new plan.
///
/// Whole-portfolio figures for five stock/bond mixes, most aggressive
/// first: 100/0, 80/20, 60/40, 40/60 and 20/80 (`strategy_stock_share`).
/// A projection never weights an asset class; only a historical replay
/// reads the mixes.
///
/// These are only what a *new* plan starts from. A saved plan carries its
/// own figures — including ones from before these defaults, which were
/// 7.5 / 6.7 / 5.9 for the three tiers there were then — and keeps them
/// until the user resets them in the Assumptions pane. Before #129 the
/// per-class defaults blended to 7.45 / 6.675 / 5.9, and a plan carried
/// across that change kept its own blend too — see `AssumptionsWire`.
pub fn default_strategy_returns() -> StrategyRates {
    StrategyRates {
        very_aggressive: 0.0692,
        aggressive: 0.0635,
        moderate: 0.0573,
        conservative: 0.0506,
        very_conservative: 0.0435,
    }
}

/// Annualized standard deviation for each strategy, seeding
/// `Assumptions::strategy_volatility` — for a new plan, and also for any
/// plan written before #129, which carries no per-strategy figure of its
/// own.
///
/// Whole-portfolio figures for the same five mixes as
/// `default_strategy_returns`. A saved plan keeps its own, as above; the
/// three-tier defaults before these were 15.5 / 11.5 / 9.0.
///
/// History: #129 replaced four independent per-class draws, which implied
/// 12.4 / 9.7 / 9.0 for the 90/10, 70/30 and 50/50 mixes of that time —
/// too narrow, because independent draws let equity diversify against
/// equity. Giving a pre-#129 plan whole-portfolio figures widened its fan
/// and lowered its reported probability of success (the demo base scenario
/// went 0.948 → 0.881 at 2,000 paths). It is the one place this project
/// knowingly broke "an upgrade never changes a saved plan's output", and it
/// broke it because the old number was wrong.
pub fn default_strategy_volatility() -> StrategyRates {
    StrategyRates {
        very_aggressive: 0.1303,
        aggressive: 0.1102,
        moderate: 0.0912,
        conservative: 0.0742,
        very_conservative: 0.0609,
    }
}

/// The share of each strategy held in stocks, the rest in bonds: the mixes
/// `default_strategy_returns` describes, most aggressive first.
///
/// A projection never reads it — growth is one number per strategy (#129).
/// A historical replay does: it has no typed return to use, so each tier
/// earns this blend of the year's stock and bond returns, rebalanced to it
/// every year by construction (#178). It is also what the Assumptions pane
/// says each tier stands for, so the two cannot disagree.
pub fn strategy_stock_share() -> StrategyRates {
    StrategyRates {
        very_aggressive: 1.0,
        aggressive: 0.8,
        moderate: 0.6,
        conservative: 0.4,
        very_conservative: 0.2,
    }
}

pub fn default_assumptions() -> Assumptions {
    Assumptions {
        // Roughly the long-run US average, and deliberately above the 2%
        // target a shorter window would suggest. This is not only a display
        // divisor: it indexes the tax brackets and contribution limits
        // forward and escalates every stream set to grow with inflation, so
        // the cost of seeding it low is spread across the whole projection
        // rather than confined to the today's-dollars toggle. Against the
        // nominal returns above it implies a 3.25% real return for
        // `Aggressive`.
        inflation: 0.03,
        strategy_returns: default_strategy_returns(),
        strategy_volatility: default_strategy_volatility(),
        filing_status: FilingStatus::Single,
        // No state selected by default — we don't know where the user
        // lives; the state picker prefills a real bracket schedule once
        // they choose one.
        state_tax: StateTaxProfile::none(),
        plan_end_age: 95,
        // Never, until the user says when — see the field docs for why the
        // answer differs either side of retirement.
        sweep_surplus_from: None,
        // No step-down until the user picks one — see the field docs.
        survivor_expense_factor: 1.0,
        // Held equal to `inflation` above, because SSA's COLA tracks CPI-W
        // and the two are the same underlying quantity. A COLA that lags
        // inflation is a real possibility but it is a *choice*, and a
        // default should not make it silently: a new plan would otherwise
        // assume benefits lose purchasing power every year without saying so.
        social_security_cola: 0.03,
        social_security_reduction: None,
        reinvest_into: None,
        drawdown: Default::default(),
        // Roughly what a broad US stock index fund distributes. A new plan
        // starts here so its brokerage tax is honest from the first
        // projection; a plan saved before the field existed loads at 0.0
        // instead (`Assumptions::dividend_yield`), so upgrading never moves
        // its projection — the split `social_security_cola` already makes.
        dividend_yield: 0.013,
    }
}

/// The presets on the built-in tax figures.
pub fn presets() -> Presets {
    presets_for(TaxFigures::built_in())
}

/// The presets on `tax_figures`. Some state deductions follow the federal
/// one, so the figures are an argument rather than a field to overwrite.
pub fn presets_for(tax_figures: TaxFigures) -> Presets {
    Presets {
        default_assumptions: default_assumptions(),
        state_tax_presets: state_tax_presets(&tax_figures.federal),
        tax_figures,
        strategy_stock_share: strategy_stock_share(),
    }
}

/// The invented example household — Alex and Jordan and their invented
/// balances. It is the fixture every engine test projects against, and the
/// plan the app writes when the user explicitly asks to load an example to
/// look around.
///
/// It is **not** what a fresh install bootstraps: until #103 it was, and a
/// new user's first screen was a complete projection for a household that
/// does not exist, with nothing saying so. A new install now starts empty
/// (see [`new_plan`]).
///
/// Per CLAUDE.md this household stays invented — it is public, committed,
/// and screenshotted, and must never be seeded from anyone's real plan.
pub fn seed_plan() -> Plan {
    let alex = "alex".to_string();
    let jordan = "jordan".to_string();
    Plan {
        id: "base-plan".to_string(),
        schema_version: SCHEMA_VERSION,
        name: "Base plan".to_string(),
        sample: true,
        people: vec![
            Person {
                id: alex.clone(),
                name: "Alex".to_string(),
                birth: YearMonth::new(1983, 8),
                retirement: YearMonth::new(2038, 8),
                life_expectancy_age: 88,
            },
            Person {
                id: jordan.clone(),
                name: "Jordan".to_string(),
                birth: YearMonth::new(1987, 6),
                retirement: YearMonth::new(2042, 8),
                life_expectancy_age: 96,
            },
        ],
        accounts: vec![
            Account {
                id: "taxable-brokerage".to_string(),
                owner: alex.clone(),
                kind: AccountKind::Taxable,
                name: "Taxable Brokerage".to_string(),
                balance: 150_000.0,
                cost_basis: Some(110_000.0),
                allocation: AllocationRef::Aggressive,
                plan_type: PlanType::None,
                contributions: vec![Contribution::until_retirement(
                    "taxable-brokerage-contribution",
                    ContributionRule::FlatAmount {
                        amount: 40_000.0,
                        growth: GrowthRule::None,
                    },
                    &alex,
                )],
                one_time_contributions: vec![],
                employer_match: None,
                rule_of_55: false,
            },
            Account {
                id: "alex-401k".to_string(),
                owner: alex.clone(),
                kind: AccountKind::TraditionalPreTax,
                name: "Alex 401(k)".to_string(),
                balance: 400_000.0,
                cost_basis: None,
                allocation: AllocationRef::Aggressive,
                plan_type: PlanType::EmployerPlan,
                // Intent rather than a frozen figure: a fresh install then
                // indexes the limit forward and picks up catch-up as the
                // owner ages, instead of deferring 2026's number in 2041.
                contributions: vec![Contribution::until_retirement(
                    "alex-401k-contribution",
                    ContributionRule::FederalMaximum,
                    &alex,
                )],
                one_time_contributions: vec![],
                employer_match: None,
                rule_of_55: false,
            },
            Account {
                id: "jordan-roth".to_string(),
                owner: jordan.clone(),
                kind: AccountKind::Roth,
                name: "Jordan Roth IRA".to_string(),
                balance: 80_000.0,
                cost_basis: None,
                allocation: AllocationRef::Moderate,
                plan_type: PlanType::Ira,
                contributions: vec![Contribution::until_retirement(
                    "jordan-roth-contribution",
                    ContributionRule::FederalMaximum,
                    &jordan,
                )],
                one_time_contributions: vec![],
                employer_match: None,
                rule_of_55: false,
            },
        ],
        streams: vec![
            CashFlowStream {
                id: "alex-salary".to_string(),
                name: "Alex salary".to_string(),
                owner: Some(alex.clone()),
                direction: StreamDirection::Income,
                annual_amount: 140_000.0,
                start: StreamBoundary::PlanStart,
                end: StreamBoundary::AtRetirement(alex.clone()),
                growth: GrowthRule::Inflation,
                survivor_percentage: None,
                kind: StreamKind::General,
            },
            CashFlowStream {
                id: "jordan-salary".to_string(),
                name: "Jordan salary".to_string(),
                owner: Some(jordan.clone()),
                direction: StreamDirection::Income,
                annual_amount: 110_000.0,
                start: StreamBoundary::PlanStart,
                end: StreamBoundary::AtRetirement(jordan),
                growth: GrowthRule::Inflation,
                survivor_percentage: None,
                kind: StreamKind::General,
            },
            CashFlowStream {
                id: "household-spending".to_string(),
                name: "Household spending".to_string(),
                owner: None,
                direction: StreamDirection::Expense,
                annual_amount: 96_000.0,
                start: StreamBoundary::PlanStart,
                end: StreamBoundary::PlanEnd,
                growth: GrowthRule::Inflation,
                survivor_percentage: None,
                kind: StreamKind::General,
            },
        ],
        social_security: vec![SocialSecurityBenefit {
            id: "alex-social-security".to_string(),
            owner: alex,
            benefit_at_fra: 32_000.0,
            // Derived from the birth year rather than stated: 1983 is in the
            // 1960-and-later cohort, so this is 67 — the figure the seed
            // always carried.
            full_retirement_age: None,
            claiming_age: 70,
            cola_override: None,
        }],
        assumptions: default_assumptions(),
        sim_config: SimConfig {
            start: YearMonth::new(2026, 1),
            period: PeriodLength::Year,
            display_real_dollars: false,
        },
    }
}

/// An empty plan for a household the user has just described: their people,
/// and nothing else. No accounts, no income, no spending — those are what
/// the user is about to enter, and inventing placeholders for them is what
/// [`seed_plan`] is for and what a *new* plan must never do (#103).
///
/// `start` is passed in rather than read from a clock: the engine is a pure
/// library, so "now" is the adapter's call.
pub fn new_plan(name: &str, start: YearMonth, people: Vec<Person>) -> Plan {
    Plan {
        // Assigned by the storage layer, which owns file-name uniqueness.
        id: String::new(),
        schema_version: SCHEMA_VERSION,
        name: name.to_string(),
        sample: false,
        people,
        accounts: Vec::new(),
        streams: Vec::new(),
        social_security: Vec::new(),
        assumptions: default_assumptions(),
        sim_config: SimConfig {
            start,
            period: PeriodLength::Year,
            display_real_dollars: false,
        },
    }
}
