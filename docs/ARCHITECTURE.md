# Architecture

How the Retirement Planner is built, and why. It covers the data model, the
engine's conventions, the adapter's files and commands, the frontend's
shape, what the design was shaped to accept, and where it would push back.
It describes code that exists; current and planned work lives in GitHub
issues. Read it before changing the engine, and when a change makes a
statement here untrue, update it in the same PR.

Field-level truth is the code: `crates/engine/src/model/*.rs` and the ts-rs
output in `src/types/generated/`. What follows is the shape and the reasons.

---

## 1. Foundational decisions

A local, privacy-first retirement projection tool (ProjectionLab- and
Boldin-inspired): Tauri v2, a React/TypeScript frontend, and a pure-Rust
engine. It started as a deterministic annual projection with data models and
traits shaped so Monte Carlo, bracket tax and survivor modelling would slot
in without refactoring core state, and they did.

1. **A pure engine crate, with no Tauri dependencies.** The simulation lives
   in `crates/engine` as a plain Rust library; `src-tauri` is a thin adapter
   (commands and file I/O). The engine is unit-testable with `cargo test`,
   Monte Carlo threading (rayon) stays isolated from the Tauri runtime, and a
   WASM compile path stays open.
2. **One source of truth for types.** Rust structs derive `serde` and
   **`ts-rs`**, which generates the TypeScript interfaces in
   `src/types/generated/`. Hand-maintained parallel TS/Rust models are the
   biggest silent-drift risk in a Tauri app. (`ts-rs` over `tauri-specta`:
   simpler and stable, with no macro coupling to Tauri command signatures.
   Revisit specta if typed `invoke` bindings are ever wanted.)
3. **Nominal dollars, with a deflator.** The engine simulates in nominal
   dollars and emits a cumulative inflation factor per period, at the period's
   start (`deflator`) and at its end (`deflator_end`); the today's-dollars
   view is a frontend division. The factor comes from the run's
   `PriceLevel` — the plan's one inflation rate, or a year-by-year path for
   a historical replay (see "The price level"). `strategy_returns` are nominal *and
   arithmetic* annual means — see "The return is an arithmetic mean" below.
4. **Month-native time, year-stepped.** Every date is a `YearMonth`, so
   "born Aug 1983, retires Aug 2038" is exact rather than rounded to years.
   The engine iterates over periods laid on calendar-year boundaries: period
   0 runs from the plan's start month to the following January, a prorated
   stub when that month is not January, and every later period is a whole
   calendar year. Boundaries are prorated within a period by month. The
   original claim that monthly resolution would be "a config change, not a
   schema migration" is withdrawn: `PeriodLength::Month` is still in the
   schema, but the tax model, contribution limits, the filing-status switch
   and RMDs are calendar-year rules that would first have to be aggregated
   across periods. See "Time conventions".
5. **The engine is a pure function.** `simulate(&Plan, &TaxFigures, &dyn
   ReturnModel, &dyn TaxModel, &dyn DrawdownStrategy, path_id) ->
   Projection`. No mutable global state; each run owns its state. Monte
   Carlo is the same loop run N times with a seeded stochastic
   `ReturnModel`, parallelized with rayon — embarrassingly parallel by
   construction. What no return can change is worked out once and shared
   (see "Planning a run, then running paths").
6. **Strategy traits from the start.** `ReturnModel`, `TaxModel` and
   `DrawdownStrategy` each began with one impl. `StochasticReturns`,
   `BracketTax` and `SurvivorTax` each arrived later as a new impl behind an
   unchanged trait, with no edit to the simulation loop — the property the
   traits exist to buy.
7. **Cost basis is tracked in taxable accounts** from the first version,
   before any tax model read it: capital-gains modelling needs the ledger
   history, and retrofitting basis tracking into an engine that has been
   mutating balances is painful.
8. **Accounts have owners.** Every account references a `PersonId`.
   Staggered retirements, RMD ages, catch-up contribution ages and survivor
   modelling all depend on per-person ownership.
9. **`f64` for money.** This is projection math — compounding, random draws
   — not accounting; integer cents buy nothing and complicate Monte Carlo.
   Round at the display layer.
10. **Income and expenses are generic dated cash-flow streams** — salary,
    spending, pensions and one-offs share one shape. Social Security is the
    exception: a first-class `SocialSecurityBenefit` (PIA and claiming age)
    resolved into a stream at simulate time, so the claiming age stays
    interactively recomputable instead of being a hand-computed dollar
    figure.
11. **Persistence is YAML files**, one per *household* (its facts plus every
    scenario branched from them, #109), with a `schema_version`, in a
    user-visible and user-configurable folder — `~/Documents/Retirement
    Planner` by default, or `~/RetirementPlanner` if Documents cannot be
    resolved. No SQLite, no cloud. Writes are atomic (temp file, then
    rename) with a `.bak` of the previous version. `data/` next to the repo
    is git-ignored for anyone who keeps files there.
12. **Scenarios have stable identity.** Each carries an `id` distinct from
    its editable `name`; the adapter lists, duplicates, deletes and switches
    them, and the Scenarios screen overlays up to five of one household's
    with a comparison table.
13. **Recharts and Zustand.** Recharts draws ~60 annual points of stacked
    areas and the Monte Carlo fan comfortably. Chart components consume
    pure view-model builders, not the charting library's shapes, so the
    library is not load-bearing and could be swapped. Zustand holds inputs
    and results separately, so a stale result is detectable.
14. **Blind spots were named up front** so the schema would not fight them:
    employer match, RMDs, IRMAA and ACA cliffs, catch-up contributions,
    limit indexing, capital gains versus ordinary income, rebalancing,
    survivor scenarios and filing status. Naming them early is what made
    match, catch-up tiers, limit indexing, survivors, filing status and RMDs
    additive when they were built — none needed a schema migration. RMDs
    needed nothing beyond `Account::owner` and `Person::birth`. IRMAA, ACA
    cliffs and rebalancing are still unbuilt; see "Where the current design
    pushes back".

---

## 2. System overview

```
┌──────────────────────────────────────────────────────┐
│  React/TS frontend (src/)                            │
│  Rail ─► screens ─► Zustand store ─► debounced invoke│
│  charts ◄─ pure *Data.ts view-models ◄─ Projection   │
└──────────────────────┬───────────────────────────────┘
                       │ Tauri IPC (serde JSON)
┌──────────────────────┴───────────────────────────────┐
│  src-tauri (thin adapter)                            │
│  commands: projection · Monte Carlo · backtest ·     │
│    plans and scenarios · household refresh · tax     │
│    figures · storage and settings · export           │
│  persistence: YAML households, atomic writes,        │
│    versioned, user-configurable location             │
└──────────────────────┬───────────────────────────────┘
                       │ plain Rust call
┌──────────────────────┴───────────────────────────────┐
│  crates/engine (pure library, no Tauri)              │
│  model · simulate() · TaxFigures · traits:           │
│  ReturnModel │ TaxModel │ DrawdownStrategy           │
└──────────────────────────────────────────────────────┘
```

### Directory layout

```
retirement/
├── Cargo.toml                 # workspace: crates/engine, src-tauri
├── package.json               # pnpm scripts: demo, check, app:build, …
├── crates/engine/
│   ├── src/
│   │   ├── lib.rs             # run_deterministic, run_monte_carlo(_with),
│   │   │                      # run_backtest(_cohort), tax_model()
│   │   ├── model/             # plan, person, account, stream, assumptions,
│   │   │                      # strategy (StrategyRates), drawdown (policy),
│   │   │                      # social_security,
│   │   │                      # tax_profile, tax_figures, household
│   │   │                      # (facts/policy split, compose/decompose),
│   │   │                      # account_changes (what a changed account
│   │   │                      # does to a scenario's settings),
│   │   │                      # validation, number (a .nan reads as NaN,
│   │   │                      # so validation can name it), year_month,
│   │   │                      # price_level (the run's inflation, constant
│   │   │                      # or a path),
│   │   │                      # legacy (pre-#129 asset classes, read only
│   │   │                      # by migration)
│   │   ├── sim/               # mod.rs (simulate, the loop, recorders),
│   │   │                      # planning (what every path shares), period
│   │   │                      # (the steps that differ by path),
│   │   │                      # contributions,
│   │   │                      # early_access (the early-withdrawal penalty),
│   │   │                      # required_distributions, survivor,
│   │   │                      # monte_carlo, historical (backtest),
│   │   │                      # projection (snapshot types)
│   │   ├── strategies/        # returns.rs, tax.rs, drawdown.rs (traits + impls),
│   │   │                      # phased.rs (PhasedDrawdown)
│   │   ├── presets.rs         # index_to, rmd_age, Uniform Lifetime table,
│   │   │                      # default assumptions, strategy stock shares,
│   │   │                      # seed_plan, new_plan
│   │   └── state_tax_data.rs  # what the state picker fills in, per filing status
│   ├── data/                  # historical_us.csv: Shiller's annual series
│   └── tests/                 # golden-file, micro-case, property, and
│                              # per-feature tests
├── src-tauri/
│   ├── src/
│   │   ├── main.rs            # the binary: calls retirement_lib::run()
│   │   ├── lib.rs             # command registration
│   │   ├── commands.rs        # every #[tauri::command]
│   │   ├── storage.rs         # household YAML I/O, compose/decompose at the edge
│   │   ├── account_changes.rs # settles scenarios on save, and says which it changed
│   │   ├── refresh.rs         # the balance-refresh sitting (#111)
│   │   ├── quit.rs            # saves before quitting, by every route
│   │   ├── tax_figures.rs     # tax-figures.yaml: load, save, copy
│   │   ├── opened.rs          # which scenario a command is about, and which file it came from
│   │   ├── settings.rs        # settings.json; RETIREMENT_DATA_DIR
│   │   ├── migrate.rs         # copy-forward migrations
│   │   ├── released_files.rs  # test only: what released files project to
│   │   ├── pdf.rs             # macOS: headless paginated PDF of the report
│   │   └── pdf_file.rs        # where it prints to, and how that reaches the chosen name
│   ├── tests/demo_fixtures.rs # generates and checks fixtures/demo/
│   └── tauri.conf.json
├── src/
│   ├── components/
│   │   ├── layout/            # the shell (Dashboard, Rail, StatusBand), one
│   │   │                      # screen per rail destination, WelcomeScreen,
│   │   │                      # LoadFailedScreen, NoProjection,
│   │   │                      # the Settings dialog and TaxFiguresEditor,
│   │   │                      # ReportView
│   │   ├── inputs/            # InputsScreen and its People / Accounts /
│   │   │                      # Spending / Assumptions sections and cards
│   │   └── charts/            # chart components, and the pure *Data.ts
│   │                          # view-model builders they consume
│   ├── store/planStore.ts     # Zustand: plan, projection, Monte Carlo, UI state
│   ├── store/useMonteCarloBatch.ts # Monte Carlo for the screens that compare plans
│   ├── store/whatIfStore.ts   # What-if's settings, in memory while the app is open
│   ├── lib/                   # invoke wrappers (api.ts), formatting,
│   │                          # warnings, whatIf, returns, yearBoundary, …
│   └── types/generated/       # ts-rs output — never hand-edited
├── fixtures/demo/             # the committed, invented demo household, its
│                              # golden projections, screens/: what the engine
│                              # returns for it, as JSON the screen tests render,
│                              # and released/: the file as each release shipped it
├── scripts/
│   ├── warm-actool.sh         # release bundling workaround; see CLAUDE.md
│   └── build-historical-data.mjs # ie_data.xls → crates/engine/data/
└── data/                      # optional local plans dir, git-ignored
```

---

## 3. Data model

### Household, scenario, and the `Plan` between them

`Plan` is what the engine simulates and what crosses IPC. Since #109 it is
not what a file holds. A file holds one household's **facts** — written
once, observed, dated — and every **scenario** branched from them, which
carries only **policy**: what varies between branches. `compose` and
`decompose` are the only road between the two, and nothing under `sim/`
imports any of this.

```rust
pub struct HouseholdFile {       // one YAML file per household
    pub schema_version: u32,
    pub id: HouseholdId, pub name: String, pub sample: bool,
    pub as_of: YearMonth,        // the month the balances are as of ==
                                 // every scenario's sim_config.start
    pub people: Vec<HouseholdPerson>,           // id, name, birth
    pub accounts: Vec<HouseholdAccount>,        // identity, kind, allocation,
                                                // + observations, newest last
    pub social_security: Vec<HouseholdBenefit>, // the statement's figures
    pub scenarios: Vec<Scenario>,
}

pub struct Observation { pub as_of: YearMonth, pub balance: f64, pub cost_basis: Option<f64> }

pub struct Scenario {            // only what varies between branches
    pub id: PlanId, pub name: String, pub display_real_dollars: bool,
    pub people: BTreeMap<PersonId, PersonPolicy>,       // retirement, life expectancy
    pub accounts: BTreeMap<AccountId, AccountPolicy>,   // contributions, one-time
                                                        // contributions, employer match
    pub social_security: BTreeMap<SocialSecurityBenefitId, BenefitPolicy>, // claiming age, COLA
    pub streams: Vec<CashFlowStream>,
    pub assumptions: Assumptions,
}

pub fn compose(&Household, &Scenario) -> Result<Plan, ComposeError>;
pub fn decompose(&Plan, previous: &Household) -> (Household, Scenario);
```

`decompose` destructures `Plan` exhaustively on purpose: a new field is a
compile error until it has been given a side. The rule for choosing one: a
figure read off a statement — a balance, a birth month, how an account is
invested today — is a household fact; a choice or an assumption is scenario
policy. A balance is therefore written once however many scenarios exist,
and two scenarios can differ only on the decisions being compared.

Every save goes through `decompose`, and a save is not a reading: an account
whose balance and cost basis both equal its newest observation keeps that
observation, date included. A change to either is a correction to it — the
observation is amended, not added to, and dated the household's `as_of`
(#226). The comparison is with what is stored, so an edit and its undo saved
one after the other leave the later date.

#### When an account changes

What an account is, and whose it is, is a household fact. Settings that only
make sense for some kinds of account, or that name an account, are scenario
policy. So one edit can make a setting impossible in scenarios that aren't
open (#202, #227). `engine::model::settle_accounts(plan, before)` brings one
scenario's settings in line with accounts that were added, removed, retyped
or given to another person since `before`:

| Setting | What happens |
|---|---|
| Employer match, Rule of 55 | Removed when the app doesn't offer it for that type of account |
| `deposit_into`, `reinvest_into` | Back to the default when the account is gone or can't take the money |
| A withdrawal stack's entry | Removed with the account. An emptied stack stays: it draws every account in the default order, which is what followed the removed one |
| A contribution that starts or ends at the owner's retirement | Follows the new owner's |
| A contribution to an employer plan that runs past the owner's retirement | Ends at that retirement |
| "Federal maximum" on an account with no maximum | A contribution of $0 |
| A one-time contribution the account can't take | Left as it is and reported. The scenario doesn't project until the user removes it |

It touches nothing else. A setting that was already impossible stays as it is
unless an account it belongs to or names is the one that changed, so an
unrelated edit never rewrites a sibling. Settling twice changes nothing more.
Its tests of what an account can take are validation's own functions, and it
destructures `Account` and `Assumptions` exhaustively, so a new field there is
a compile error until someone decides what an account change does to it.

### The `Plan`

```rust
pub struct YearMonth { pub year: i32, pub month: u8 }   // ordered; month-index arithmetic

pub struct Plan {
    pub id: PlanId,                  // the scenario's stable identity (#6)
    pub schema_version: u32,
    pub name: String,
    pub sample: bool,                // the invented example household; survives a rename (#103)
    pub people: Vec<Person>,
    pub accounts: Vec<Account>,
    pub streams: Vec<CashFlowStream>,
    pub social_security: Vec<SocialSecurityBenefit>,  // resolved into streams at simulate time
    pub assumptions: Assumptions,
    pub sim_config: SimConfig,
}

pub struct Person {                  // + id, name
    pub birth: YearMonth,
    pub retirement: YearMonth,
    // Mortality is per person, not per household: `AtDeath` resolves against
    // this directly, and `Plan::end_month` takes the max across everyone, so
    // the horizon runs to the last survivor.
    pub life_expectancy_age: u8,
}

pub enum AccountKind { Taxable, Savings, TraditionalPreTax, Roth, Hsa }
// Orthogonal to AccountKind: tax treatment versus statutory bucket. A Roth
// 401(k) and a Roth IRA are taxed the same and capped separately; a
// traditional IRA and a Roth IRA are taxed differently and share one cap.
// 457(b) was a new variant when it arrived, not a rework, and so was
// family HSA coverage (#150): `Hsa` is self-only, `HsaFamily` family.
pub enum PlanType { EmployerPlan, Plan457b, Ira, SimpleIra, SepIra, Hsa, HsaFamily, None }

pub struct Account {                 // + id, name
    pub owner: PersonId,
    pub kind: AccountKind,
    pub plan_type: PlanType,         // limit bucket; the cap is shared per person per year
                                     // (a family HSA's, per household)
    pub balance: f64,                // nominal, as of the household's as_of
    // After-tax dollars in the balance: a taxable account's basis, a Roth's
    // contributions to date. Splits a withdrawal into principal and gains,
    // and on a Roth into what comes back free before 59½ and what does not.
    pub cost_basis: Option<f64>,
    pub allocation: AllocationRef,   // a strategy, or a fixed rate of its own
    pub contributions: Vec<Contribution>,               // dated entries; they sum
    pub one_time_contributions: Vec<OneTimeContribution>,
    pub employer_match: Option<EmployerMatch>,
    // Elects the Rule of 55, which the engine then checks against the
    // owner's dates — see "Early withdrawal".
    pub rule_of_55: bool,
}

// See "Growth is one number per strategy" for why this is not a
// per-asset-class table with per-account weights over it (#129).
pub enum AllocationRef {
    VeryAggressive, Aggressive, Moderate, Conservative, VeryConservative,
    FixedRate(f64),
}
pub struct StrategyRates {               // one field per named variant above
    pub very_aggressive: f64, pub aggressive: f64, pub moderate: f64,
    pub conservative: f64, pub very_conservative: f64,
}

pub enum ContributionRule {
    // resolved against the owner's salary each period; step_up escalates it
    PercentOfSalary { percent: f64, step_up: Option<StepUp> },
    // annual figure, nominal by default; growth is the transfer the owner
    // raises each year, in simulation-start dollars like a stream's amount
    FlatAmount { amount: f64, growth: GrowthRule },
    FederalMaximum,                  // intent, resolved against the indexed limits
}
// A 401(k) plan document's auto-escalation: "10% now, up a point a year
// until 15%". Inside PercentOfSalary, so escalating a flat amount or a
// federal maximum — neither a percentage — cannot be written down.
pub struct StepUp { pub points_per_year: f64, pub cap: f64 }

// One dated contribution: a rule over a window in the stream vocabulary.
pub struct Contribution {            // + id, name (optional; what it is for)
    pub rule: ContributionRule,
    pub start: StreamBoundary,
    pub end: StreamBoundary,         // exclusive
}

// A lump sum from outside the plan — a house sale — landing once. Not paid
// out of household cash, so not a Contribution; brokerage or savings only.
pub struct OneTimeContribution {     // + id (shares the account's id space), name
    pub amount: f64,                 // start dollars under Inflation, nominal under None
    pub growth: GrowthRule,          // grown from plan start to the landing period's start
    pub date: StreamBoundary,        // Date | AtRetirement | AtAge | AtDeath
}

// Per account, because the formula belongs to one employer's plan document.
// Vesting is deliberately deferred: every employer dollar counts as vested.
// The name is historical — it held only a match before #160.
pub struct EmployerMatch {
    pub nonelective_percent: f64,    // paid on salary alone, no deferral needed
    pub tiers: Vec<MatchTier>,       // ordered: "first 3%", "next 2%"
    pub destination: MatchDestination,   // PreTax | Roth
    pub deposit_into: Option<AccountId>, // None = the automatic rule (#175)
}

// Generic dated stream: salary, spending, pensions, one-offs.
pub struct CashFlowStream {          // + id, name
    pub owner: Option<PersonId>,
    pub direction: StreamDirection,  // Income | Expense
    pub annual_amount: f64,          // start dollars (a pension: its first check)
    pub start: StreamBoundary,
    pub end: StreamBoundary,
    pub growth: GrowthRule,          // Inflation | Fixed(rate) | None
    // A pension's or annuity's survivor share. When set, it overrides `end`
    // in both directions at the owner's death: the full amount stops there
    // even if `end` runs later, and this fraction continues to plan end.
    pub survivor_percentage: Option<f64>,
    // General | Pension. A pension's amount is its first check, so its
    // `growth` (COLA) compounds from its resolved start, not the plan start.
    pub kind: StreamKind,
}

// One vocabulary for every dated edge in the model: streams, contribution
// windows, one-time dates, the surplus sweep. Person-relative variants mean
// editing a retirement date moves everything tied to it. Every variant is
// valid on either side; the UI offers AtDeath only as an end.
pub enum StreamBoundary {
    PlanStart, PlanEnd, Date(YearMonth),
    AtRetirement(PersonId),
    AtAge(PersonId, u8),             // the birth month, that many years on (#131)
    AtDeath(PersonId),
}

pub struct Assumptions {
    pub inflation: f64,
    pub strategy_returns: StrategyRates,     // nominal arithmetic mean per strategy
    pub strategy_volatility: StrategyRates,  // annualized std. dev. per strategy
    // Drives the bracket and standard-deduction schedule and the Social
    // Security taxability thresholds `BracketTax` reads.
    pub filing_status: FilingStatus,
    // State income tax as an editable bracket schedule. The state picker
    // prefills it, but the stored brackets — not the state selection — are
    // what `BracketTax` evaluates, so user edits always stick.
    pub state_tax: StateTaxProfile,
    // When ordinary surplus starts being reinvested: None never,
    // Some(PlanStart) always, Some(AtRetirement(p)) from that retirement.
    pub sweep_surplus_from: Option<StreamBoundary>,
    // Where swept surplus and an RMD's reinvested remainder land. None means
    // the first Taxable or Savings account in plan order (#58).
    pub reinvest_into: Option<AccountId>,
    // Fraction of *household* spending that continues after the first death.
    // Defaults to 1.0 — no step-down — so the engine never assumes a number
    // the user did not choose.
    pub survivor_expense_factor: f64,
    pub social_security_cola: f64,   // default for benefits without their own override
    pub plan_end_age: u8,            // legacy; read only as a migration fallback
    // Which accounts fund a shortfall, and in what order. Proportional is
    // the default and what every plan saved before it loads as.
    pub drawdown: DrawdownPolicy,
    pub dividend_yield: f64,         // taxable accounts' yield, taxed as it arrives (#148)
    // An assumed cut to Social Security; see "Social Security".
    pub social_security_reduction: Option<SocialSecurityReduction>,
}

pub enum DrawdownPolicy { Proportional, Phased(Vec<DrawdownPhase>) }
pub struct DrawdownPhase {           // + id, name
    pub start: PhaseStart,           // runs until the next phase's; a past date is plan start
    pub rule: PhaseRule,             // serde(default): Stack
    pub stack: Vec<StackEntry>,      // drawn top to bottom; kept, unread, under a target
}
// "My order", or "keep MAGI near $X" (today's dollars, grown) — #187.
pub enum PhaseRule { Stack, MagiTarget { target: f64 } }
// A boundary, or the month a person reaches 59½ — statute the engine holds,
// rather than an age the user has to know to type.
pub enum PhaseStart { Boundary(StreamBoundary), PenaltyFree(PersonId) }
pub struct StackEntry { pub source: StackSource, pub floor: f64 }  // floor: today's dollars
pub enum StackSource { Account(AccountId), Kind(AccountKind) }

// PIA and claiming age, resolved into an income stream at simulate time.
pub struct SocialSecurityBenefit {   // + id
    pub owner: PersonId,
    pub benefit_at_fra: f64,         // today's dollars, from the SSA statement
    pub full_retirement_age: Option<FullRetirementAge>, // None derives it from
                                     // the owner's birth year (#149)
    pub claiming_age: u8,            // 62..=70
    pub cola_override: Option<f64>,
}

pub struct SimConfig {
    pub start: YearMonth,            // composed from the household's as_of
    pub period: PeriodLength,        // Year. Month is in the schema, unsupported,
                                     // and unread by the loop since #106
    pub display_real_dollars: bool,  // UI hint; the engine always outputs nominal + deflators
}
```

The Monte Carlo band toggle on the chart is session-only by design (see
`planStore.ts`), so there is deliberately no `show_monte_carlo_band` on the
plan.

### State tax presets

`Assumptions::state_tax` is the plan's own copy of a state's figures, and the
engine never looks anywhere else. `Presets::state_tax_presets`
(`state_tax_data.rs`) is only what picking a state copies in: a
`StateTaxPreset` with a schedule for each filing status, the tax year it was
checked for, and a sentence to show beside the picker (#218).

- **Three states are checked.** California and Illinois are typed from the
  state's own publications for tax year 2026, and Colorado for 2027, cited in
  the code and tested against them in `tests/published/state_tax.rs`. Every
  other state has `checked_tax_year: None`: one approximate single-filer
  schedule, offered to both filing statuses, which the app says is unchecked.
- **Colorado is a year ahead on purpose.** Its flat 4.4% becomes graduated
  rates in 2027 (Amendment 87). A plan holds one schedule for every year, and
  all but the first year of a new one falls under the new rates. `BracketTax`
  indexes the thresholds to inflation like every state's, though Colorado's
  law doesn't. The app says both beside the picker.
- **Colorado's deduction is the federal one.** It taxes federal taxable
  income, so `presets_for(tax_figures)` reads the deduction from the figures
  in force instead of a second copy that would go stale when
  `tax-figures.yaml` moves to another year. That only changes what the next
  pick fills in. A plan that already holds a Colorado schedule keeps it, like
  every other plan-owned figure.
- **Changing filing status refills only untouched figures.** They must equal
  one of the state's presets exactly (`src/lib/stateTax.ts`). Edited figures
  stay, and so does a preset from an earlier release or from other tax
  figures. The app then says they differ from the defaults and how to load
  those. No plan is changed on open.
- **What a `StateTaxProfile` can't hold is left out**, and listed on each
  state's function: exempt retirement income, deductions that depend on age,
  tax credits, and deductions lost above an income limit.

### Tax figures

The federal brackets, the standard deduction and every contribution limit
change each tax year, so they are one value for one tax year —
`TaxFigures { tax_year, federal: FederalTax, contribution_limits }`
(`model/tax_figures.rs`) — passed to `simulate` as an argument rather than
held as constants (#135). `FederalTax` carries both filing statuses'
standard deduction, the additional deduction for filers 65 and older,
ordinary brackets and long-term capital-gains brackets;
`ContributionLimits` carries every statutory cap and catch-up. Each figure
indexes forward from `tax_year` by the run's price level, so an
out-of-date year still projects sensibly; it just starts from older numbers.

The adapter keeps the figures in force in `tax-figures.yaml`
(`src-tauri/src/tax_figures.rs`), beside `plans/` rather than in it, since
every `.yaml` in `plans/` is read as a household. The app writes the file
from `TaxFigures::built_in()` the first time it is missing and **never
overwrites it after that**, so a release with newer built-in figures does
not move a user's numbers — the same promise a schema migration makes.
Deleting the file, or resetting it in the editor, is how a user takes new
built-ins. The file is re-read on every projection (it is a few hundred
bytes), so an edit applies at the next recalculation. A file that fails to
parse or `TaxFigures::validate` never stops a projection: the built-in
figures stand in, and the reason goes to the Settings dialog, the one place
the user is told. The in-app editor (#136) saves through the same validator,
atomically, keeping the previous file as `tax-figures.yaml.bak`.

Law with no annual publication stays in code: the Social Security
provisional-income thresholds (fixed since 1993) and full-retirement-age
table (`FullRetirementAge::for_birth_year`, fixed by the 1983 amendments),
the HSA age-55 catch-up (`HSA_CATCH_UP_55`) and the RMD ages and Uniform
Lifetime table. The legacy
contribution-bucket migration keeps its own frozen limits, so opening an old
file never depends on which year's figures are loaded.

**Publication-anchored tests (#154).** `crates/engine/tests/published/` is
the one place whose expected values come from outside the repository: every
figure of each tax year, the whole Uniform Lifetime table, the FRA tables
and claiming factors, worked federal tax years and an analytic zero-return
floor, each typed from its source (Rev. Proc. 2025-32, Notice 2025-67, Rev.
Proc. 2025-19, Pub 590-B, Pub 915, 20 CFR 404) and cited beside it, never
computed by calling the code under test. The rest of the suite — the
goldens, and tax tests that ask the tax model for their expected value —
proves the engine has not changed, not that it is right; the two errors in
#142 survived on exactly that. A new statutory rule gets its test here.

**Tax years are frozen and added, never edited.** Each year is its own
function, `TaxFigures::tax_year_2026()` and its successors, and `built_in()`
names the latest. Every test outside `published/` — the goldens and the
demo golden projections included — names the year it was written against
rather than calling `built_in()`, so moving the built-ins to a new year
breaks one assertion (`the_built_in_figures_are_the_latest_checked_year`)
and nothing else, and a golden diff always means the engine changed, never
that the calendar did. That also matches what an upgrade does: a user's
`tax-figures.yaml` is never overwritten, so a saved plan keeps projecting on
the year it was saved with. The serde fallbacks for fields added since 2026
(`additional_standard_deduction_65_2026`, `hsa_family_2026`) are pinned to
the year each field arrived for the same reason: a file from that year must
not be filled in with a later one's amount. The procedure is
`.claude/skills/update-tax-figures/SKILL.md`.

---

## 4. Engine

### `simulate` and the strategy traits

```rust
// sim/mod.rs
pub fn simulate(plan: &Plan, figures: &TaxFigures, returns: &dyn ReturnModel,
                tax: &dyn TaxModel, drawdown: &dyn DrawdownStrategy,
                path_id: u64) -> Projection;
// The same against any price level; `simulate` passes the plan's own rate.
pub fn simulate_with_prices(plan: &Plan, figures: &TaxFigures, prices: &PriceLevel,
                            returns: &dyn ReturnModel, tax: &dyn TaxModel,
                            drawdown: &dyn DrawdownStrategy, path_id: u64) -> Projection;

// strategies/
pub trait ReturnModel {
    // path_id threads the Monte Carlo path index; FixedReturns ignores it.
    fn returns_for(&self, period: PeriodIndex, path_id: u64) -> StrategyReturns;
}

pub trait TaxModel {
    fn tax(&self, income: &IncomeBreakdown, period: PeriodIndex) -> TaxResult;
    // IncomeBreakdown separates ordinary / capital gains / untaxed / Social
    // Security even though FlatTax collapses them — BracketTax needs the split.
}

pub trait DrawdownStrategy {
    // Iterates: gross withdrawal → tax via TaxModel → check net covers shortfall.
    // `base` is the period's income before the withdrawal, already taxed by
    // the caller: the gross-up stacks on it and reports only the *marginal*
    // cost, so a period's dollars meet the progressive schedule once (#54).
    fn withdraw(&self, net_needed: f64, accounts: &mut [AccountState],
                tax: &dyn TaxModel, base: &IncomeBreakdown,
                period: PeriodIndex) -> WithdrawalResult;

    // The phase in force at a period's start, for the snapshot to report.
    // Defaulted to None: a strategy without phases answers nothing.
    fn phase(&self, period: PeriodIndex) -> Option<&str> { None }
}

// Impls in the crate:
//   ReturnModel       FixedReturns, StochasticReturns (seeded, per path),
//                     HistoricalReturns (one start year's record, per cohort)
//   TaxModel          BracketTax (federal + state), SurvivorTax (two
//                     BracketTax switching at a period index); FlatTax
//                     survives only as a test fixture
//   DrawdownStrategy  ProportionalDrawdown, PhasedDrawdown — the plan's
//                     `DrawdownPolicy` picks which, in `lib.rs`
```

Both drawdown impls share one solver, `gross_up` (`strategies/drawdown.rs`):
the gross-up, the income character of a withdrawn dollar, and applying the
draw to balances and basis live there, and an impl supplies only the
allocation — how much of a gross amount each account supplies. An allocation
has to be continuous, and the net a gross leaves after the tax it adds has to
rise with the gross. `solve` finds that gross by fixed-point iteration first,
and every allocation before #187 converges there, so its answer is the one it
always was; one that exhausts its rounds falls back to bisection (see "Where
the current design pushes back", 3).

`PhasedDrawdown` (`strategies/phased.rs`) is a **waterfall over tranches**: a
tranche is a slice of one or more accounts' balances with a capacity, and a
gross amount fills each in turn, split within a tranche in proportion to the
balances behind it. In order: the phase's stack, entry by entry, down to each
entry's floor; then every account the stack does not name — penalty-free
money before penalized, and by kind within each (savings, taxable, pre-tax,
Roth, HSA), with a Roth IRA's contributions counting as penalty-free before
59½; then the floors. A floor is **soft**: released once everything else is
spent, rather than reporting a plan as failed with money still in the bank,
and reported as `FloorReleased`.

Phases run in the order of their start months, whatever order they are listed
in, except that the first listed is the one the plan opens in. A later phase
dated before plan start — a balance refresh moves the start forward on its own
— takes over at plan start, the latest such date winning, so a finished phase
never comes back (#224). Two in the same month leave the one listed later in
force.

A period a phase boundary falls inside is split at the month, as every
boundary splits a period: the need is divided by the months each phase
covers, each part is drawn down its own phase's stack, and the second stacks
on the income of the first so the period still meets the tax schedule once.
Each part is judged early or not over its own months, so a draw from the
phase that begins at 59½ is never penalized in the year of the birthday.

**A MAGI target** (`PhaseRule::MagiTarget`, #187) is the second kind of
phase: one number in place of a stack, for the years an ACA premium credit
depends on MAGI. The user had only ever ordered a stack to approximate a
threshold, so the order is the engine's, fixed and written down in
`strategies/phased.rs` and on the Withdrawals pane. The headroom is the
target, grown like a floor, less the MAGI (`IncomeBreakdown::aca_magi`, #186's
one definition) the calendar year already holds. Accounts are classed by the
period's early-access shares, as the fallback classes them:

1. **Penalty-free pre-tax and taxable, filled together to the target.** A
   pre-tax dollar adds a dollar of MAGI and a taxable dollar only its gain
   `g`, so for a gross `x` the pre-tax draw is
   `min(x, pre-tax balance, (H − g·x) / (1 − g))` — all of `x` while the need
   is under the headroom `H`, and then less pre-tax and more brokerage as the
   need grows, with MAGI pinned at the target. It keeps the Roth growing and
   still uses the low brackets.
2. **Money that adds no MAGI**: savings, Roth that comes out untaxed (a Roth
   IRA's contributions before 59½), HSA.
3. **Over the target**: the rest of the brokerage, the rest of the pre-tax,
   then Roth earnings that are taxed but not penalized.
4. **Penalized money**, last.

The target is soft, for the reason a floor is, and a year that ends over it
reports `MagiTargetExceeded` with one of two reasons, each once per phase:
`OtherIncome` (over before the phase drew anything — a salary, an RMD, a
pension) or `RanOut` (the money that keeps MAGI down was spent). Two reasons
rather than one because a phase from plan start would otherwise spend its one
warning on a working year and hide the year the bridge money runs out. A
target creates no income: a year needing less stays below it, since filling
the gap on purpose is a Roth conversion. In a period split between phases the
target's months draw **last**, so the MAGI it steers by is the calendar
year's. Two approximations, both stated: an account penalized for part of a
year counts as penalized for all of it inside a target phase, as in the
fallback; and the stub period 0 steers by the whole target, as its tax uses
the whole standard deduction.

Stage 1 is the one allocation whose per-account draw is not non-decreasing:
the pre-tax share falls as the gross rises through the pinned band. The tax
falls with it — at a constant MAGI a dollar moves from ordinary income to
capital gains, never taxed more — so the net still rises, but by
`(g / (1 − g))·(ordinary rate − gains rate)` per dollar, which exceeds 1 for a
brokerage that is mostly gain and sends the fixed point round a cycle. That is
what the bisection fallback is for, and a 90%-gain test pins it.

`lib.rs` assembles the standard configuration: `run_with` (the plan's
`SurvivorTax` and drawdown policy, both built on the same `PriceLevel` the
loop is given, over any return model), `run_deterministic` (`run_with` at
fixed returns and the plan's own inflation) and `run_monte_carlo` /
`run_monte_carlo_with` (the same over `StochasticReturns`, the second
observable and cancellable through a `RunControl`).

### Planning a run, then running paths

A run is two halves, so that Monte Carlo does the first of them once (#230):

- **`PlannedRun::new` (`sim/planning.rs`)** resolves every boundary to a month
  and works out each year's fixed part: income, spending, contributions with
  their limits and employer match, one-time deposits, the two deflators, and
  the warnings that work raises. It is given the plan, the yearly figures and
  the price level, and nothing else.
- **`run_path` (`sim/mod.rs`)** is the one simulation loop. It starts from a
  copy of the planned opening state and takes one path through the steps that
  depend on a balance, a return or the year's tax (`sim/period.rs`).

**What counts as fixed** is what follows from those three inputs alone. A
required distribution looks like a calendar rule but divides last year's
balance; savings interest has a known rate but an unknown balance; neither is
fixed. The price level is fixed for a *run*, not for a plan: a historical
replay gives each start year its own prices, so each cohort is planned
separately, and only Monte Carlo runs many paths over one plan.

A finished period goes to a **`Recorder`**, which can read it and cannot
change the run. `SnapshotRecorder` keeps full `PeriodSnapshot`s, for a
projection or a cohort. Monte Carlo's `PathRecord` keeps net worth and growth
per period and one year's withdrawals, which is all its percentiles and
diagnostics read. A caller that needs different figures is a new recorder,
never a second loop.

**The split is not allowed to show.** Results are bit-identical to working
everything out on every path, and some of the code is shaped by that. Deposits
are a list, added to a balance one at a time, because their sum would round
differently; a path's withdrawals are summed in account-id order, as a
snapshot lists them; a planned period's warnings are reported inside each
path's own year, so their order is unchanged.
`monte_carlo_matches_the_same_paths_run_one_at_a_time` rebuilds the whole
Monte Carlo result from separate projections and compares every bit. Both
sides of that plan with the same code, so the order of deposits and of
warnings is pinned separately, in `tests/planned_run.rs`.

### The period pipeline (`sim/planning.rs`, `sim/period.rs`)

The loop was one 290-line body carrying ~10 mutable locals across six
inlined steps, and the cost was not only length. With no shared picture of
the period, the two places that reach for the tax model — the bill on stream
income and the drawdown's gross-up — could not see each other, and drifted
into taxing every period **twice**, adding the two results (#54). Against a
progressive schedule that is strictly cheaper than one pass over the same
dollars, and because the gross-up started from an empty `IncomeBreakdown`
the provisional-income formula never saw a withdrawal, so no amount of
drawdown could make a Social Security benefit taxable.

What the steps are given is split by lifetime: `PlannedRun` (the plan, its
planned periods, the opening state, and the reinvestment and sweep settings —
shared by every path), `RunContext` (that plus the strategies and the path id),
`RunState` (balances, warning-dedup sets, warnings — carried period to
period), `PlannedPeriod` (one period's time coordinates, its `PlannedFlows`
and its deposits) and `PeriodState` (what one path adds to that period).
`PeriodState::base_income` is the **single** definition of a period's income
as the tax model sees it; `settle` taxes it and hands the same value to
`withdraw`, which reports what the withdrawal *adds*.

One period, in order. The first three steps are planned
(`planning::plan_period`), and a path only adds their deposits to its balances;
the rest run on every path (`period::run`):

1. `accrue_streams` — income and expenses, prorated by months active.
2. `contribute` — dated contribution entries, held to per-person limits.
3. `deposit_one_time` — money from outside the plan, straight into an account.
4. `distribute` — required minimum distributions, forced once an owner is
   past their RMD age.
5. `accrue_interest` — Savings accounts earn their rate and are taxed on it
   this same period, unlike every other account's growth, which stays
   unrealized until withdrawn. It runs before `settle` so the interest is in
   `base_income` for the one tax pass. `AccountKind::Savings` is the only
   switch: this step and `grow` are exact complements, so every account is
   priced by exactly one of them.
6. `accrue_dividends` — Taxable accounts pay `Assumptions::dividend_yield`
   as qualified dividends, reinvested into balance and basis and taxed as
   capital gain in `base_income`. See "Taxable dividends".
7. `mark_early_access` — record, on each account, the share of this
   period's withdrawals that would fall before its owner may take them
   freely. See "Early withdrawal".
8. `settle` — tax the period's whole income in one pass, then reinvest the
   leftover or gross up a drawdown against that same income.
9. `grow` — apply the period's return, net of any dividend already paid
   out of it, then hand the period to the recorder.

This is what makes a **step** a real place to put a behavior, alongside the
impls the strategy traits already offer.

### Time conventions

Every timing bug shipped so far (#29, #43, #50, #78, #92, and the survivor work in #34) came from a consumer re-deriving "which year does this belong to" on its own. The engine has one answer to each of these questions; this is the list, so a reviewer can hold a change against it.

- **Periods are calendar years, and period 0 may be a stub.** Period *n* is calendar year `start.year + n`, truncated at the front for *n* = 0, so `PeriodContext::year` is always a tax year. `new_plan_start` in the adapter puts a plan's start at the month it was created, because that is the month its balances were observed; a plan written in September therefore opens with a four-month period whose `fraction` is 4/12, and January plans are unchanged (#106). Everything scaled by a period is scaled by that fraction — flows through `overlap_fraction`, contribution caps, the RMD, and the period's return, which is compounded to the fraction rather than applied whole. The start has no editor on purpose: it is the date the balances are from, and letting the two disagree would be this bug in a new place. Since #109 it is not even a per-plan field — it is the household's `as_of`, one date for one set of balances, which every scenario composes its `sim_config.start` from. Moving it is the refresh's job, and only the refresh's (#111): `refresh_household` is the one writer that touches it, it can only move forwards and never past the current month, and it holds the two things a moved start would otherwise change silently — a `StepUp`'s escalation, which is pinned to the old start, and every start-dollar rate, which is re-stated in the new month's dollars and so is shown for the household to keep, grow or retype.
- **Boundaries are month-exact and end-exclusive.** A retirement dated 2038-08 means August is the first retired month: a salary ending `AtRetirement` pays January through July (7/12), spending starting there pays the other 5/12, and the two always sum to a whole year. A death at `month_at_age(life_expectancy_age)` works the same way, and so does `AtAge`. `overlap_fraction` in `sim/mod.rs` is the one proration primitive; every stream, contribution entry, working share and the survivor step-down goes through it.
- **Two words for the year a boundary falls in.** The *stub year* is the calendar year containing the boundary, prorated; the *first full year* is the first period starting at or after it. `SimConfig::first_full_period_at_or_after` returns the latter and is what "at retirement" figures use, so a stub year is never read as a full year of spending (#29). It answers the same way about a stub *period 0*: a month at or before the plan start maps to period 0 only when the plan starts in January, so a household already retired when they wrote a September plan has its first full retirement year in period 1. `SimConfig::first_period_after` is strict and exists for one case: the survivor tax switch, where the year of the death still files jointly and the *next* period is the first that does not. The frontend mirrors the inclusive helper twice: `planData.ts`'s `firstFullPeriodAtOrAfter`, stub clause included, searches `projection.snapshots` directly for a case that needs it (a retirement predating the plan); everything else names a boundary's two years by calendar math alone, through `yearBoundary` in `src/lib/yearBoundary.ts`, since a real snapshot is not always in scope where a milestone or a year's status is labelled. The Plan screen's tiles (#107) each say which year they show: the milestone reads "end of `stubYear`" for a mid-year retirement and, for a January one, the end of the year before, since that year's closing balance is already twelve months into retirement (#261; the cover tile divides the same balance by the first full year's expenses, and a January retirement the plan opens on reads the starting balances). Someone who retired before the plan starts has no retirement year in it: the milestone, the cover tile, the report, the "Why paths fail" card and the charts' "retires" markers say so or leave it out (`retiredBeforeStart` in `lib/currentSpending.ts`). The year inspector's ages panel gets a `retires` status in the stub year (paralleling `dies`) and `retired` from the first full year, and the cover tile and "Why paths fail" card read at the first full year.
- **A part year says which months it covers (#262).** The first period is part of a year unless the plan starts in January, and the last year's income and spending stop at the last death. `lib/partialYear.ts` works both out from the plan, mirroring `Plan::end_month`, and every screen that shows a year's flows takes its words from there: beside the year in tables and headings, a sentence under charts and tables and in both CSV files, and no "/yr" on a warning about a part year. A stream stops at its own end and not at the last death, so one ending on a typed date or at an age not reached by then still pays through December; for those plans the sentence speaks only of what ends with the plan. Growth, required withdrawals, MAGI and such a stream can all cover the whole last year, so its short label is "part year" and never names months, and only the sentence does. The default pinned year passes over a part year for the nearest whole one.
- **A stub period's tax is not scaled, and that is a decision.** `BracketTax` applies annual brackets and the whole standard deduction to whatever income a period holds, so a four-month period pays a lower effective rate than the household really pays on those months — in the world they are part of a full tax year. `tests/mid_year_start.rs` pins the figures on its test household. Scaling the thresholds would need the period's fraction inside `TaxModel::tax`, which the trait does not carry. Decided: document it and pin it with a test, so it is a stated choice rather than an oversight. It affects the one year the household is living through, and it is the same class of one-year convention as the final period running to December.
- **Statutory ages are "age attained during the calendar year"**, `year - birth.year`. Catch-up tiers, the SECURE 2.0 60–63 tier and the RMD beginning age all use it, which is the statutory rule.
- **Growth, tax and RMDs are whole-period operations.** Growth applies to the whole period's post-flow balance no matter when in the period a flow landed — for a stub, that is the period's own months: `compound(rate, fraction)` raises the period's return to its share of a year. A Monte Carlo draw below −100% counts as a total loss there, whole year or stub, so no balance goes below zero (#231). Tax is one pass over the period's totals (#54); the RMD divides the prior period's closing balance, and period 0 has no prior period so it never takes one.
- **A one-time contribution lands once, in the period its month falls in**, and is grown to that period's start rather than to its month — the deflator's own exponent, so an amount typed in today's dollars reads back exactly in the real-dollar view. Like any other flow it then earns the whole period's return: $400,000 arriving in October at 7% is credited about $21,000 it did not earn that year. Documented rather than prorated, as for contributions. A month outside `[start, horizon)` never lands at all.
- **A snapshot carries two price levels, and a figure is divided by the one for the moment it describes** (#146). `deflator` is the price level at the period's start, `PriceLevel::growth(0, years_elapsed)` — `(1 + inflation)^years_elapsed` at the plan's one rate; `deflator_end` is at its end, `growth(0, years_elapsed + fraction)`, which is the next period's `deflator` because periods tile the timeline (for a stub period 0 it is the factor at the January the stub runs to, not a year on). Flows — income, expenses, taxes, contributions, withdrawals — are grown by the same exponent as `deflator`, so they deflate exactly by it. Growth is not a flow and not a division: see "Growth above inflation". `balances` and `net_worth` are end-of-period figures and take `deflator_end`: divided by the start factor they would carry a year of inflation the factor does not remove, reading every real balance about 3% high at the default assumption. An account earning exactly the inflation rate is the pin — flat in real dollars, in every period including a stub — and `tests/real_dollars.rs` holds it to 1e-9. `PeriodPercentiles` carries the same pair, and its percentiles are net worth, so they take the end factor. The frontend picks by name, `flowDivisor` or `balanceDivisor` in `src/lib/deflate.ts`, never by field, because the wrong one type-checks and looks plausible on screen. `coverYears` is the one ratio of the two and is deliberately taken from the nominal figures.
- **The final period runs to December.** The horizon is `Plan::end_month`, the last survivor's death month, which is rarely January; the last period is the calendar year it falls in. Streams stop at the horizon, but that year's growth, tax and any required distribution are computed for the whole year, so "at plan end" figures include the months after the last death. Documented rather than fixed: it moves one figure, on one year, by a few percent. The fraction-scaled growth #106 added does *not* reach it — the last period is a whole calendar year by construction, so its fraction is 1; making the tail exact would mean truncating the final period the way period 0 is truncated, which is a separate change and not one anything currently needs.
- **Monthly periods are not supported.** `PeriodLength::Month` stays in the schema so nothing migrates, but running it would apply annual brackets to one month of income, cut every contribution cap to a twelfth, switch filing status the month after a death, and compute RMDs on the prior month's balance.

### The price level (`model/price_level.rs`)

Inflation was one scalar, `Assumptions::inflation`, raised to a power at each place that needed it: the deflators, every `GrowthRule::Inflation` amount (streams, contributions, one-time deposits), the drawdown floors, the federal and state tax schedules and the statutory contribution limits. That is right for a projection at an assumed rate and wrong for a historical replay. 1970s returns without 1970s inflation flatter a plan badly, because those years' high nominal returns were largely inflation, and an expense growing at 3% would never feel it.

Two answers were open: replay historical *real* returns over the plan's own inflation, or let each year carry its own. The second won (#178). It is the only one that can show a year's actual CPI beside its returns, and the only one where high inflation does what it really did to a taxed household: gains that only kept pace with prices are taxed as gains. The cost is that "today's dollars" is now per path. Two historical cohorts' real figures are each in plan-start dollars, but deflated by different histories.

`PriceLevel` is the result: `Constant(rate)` is the old scalar, always the plan's own assumption, and `Path(PricePath)` is one annual rate per period, with the plan's own rate outside the sequence. It answers on two clocks, because the engine already had two:

- `growth(from, years)` measures from the plan start in fractional years. That is the deflator's exponent and the stream convention's. A stub period 0 takes its rate for the months it covers, as it takes its share of a year's return.
- `over_calendar_years(from, to)` measures January to January. This is how the tax schedules and limits index from the tax year their figures were published for.

**Social Security grows by `cola_growth`, on the first of those clocks** (#229). A cost-of-living adjustment follows prices, but the plan types it as a rate of its own (`social_security_cola`, or a benefit's `cola_override`), so on a `Path` that rate is read against the plan's inflation: the benefit grows by the path's prices times `((1 + cola) / (1 + inflation))^years`. A rate that matches the inflation assumption stays flat in today's dollars, and one half a point below it keeps losing the same share of its buying power every year. The gap is kept as a ratio rather than a difference because that is what makes a benefit worth the same in today's dollars in every replay as on the Plan screen; a difference would let the real benefit depend on how high the era's inflation was. On `Constant` the typed rate is used as typed, so no run at the plan's own inflation moved. The rule covers every benefit stream, the survivor's included, and counts from the plan start as those amounts do. Every other `GrowthRule::Fixed`, a pension's among them, stays the rate that was typed.

`Constant` computes `(1 + rate)^years` with exactly the exponent each call site computed before, so every saved plan projects bit-for-bit as it did; this was checked byte-for-byte against the previous build on the seed and demo plans, deterministic and Monte Carlo. `tests/price_level.rs` pins the rest. A path at the plan's own rate projects as the constant does. And over a path that moves (deflation included), an account earning each year's inflation stays flat in real dollars, an inflation-grown expense stays flat in real dollars, and a flat real income pays a flat real tax.

The price level is a run argument, not a plan field, so no schema changed. `simulate_with_prices` takes it, and the tax model and the phased drawdown are built on it too. A run that handed them different ones would index the brackets on one history and deflate on another, which is why `lib::run_with` builds all three together.

### Returns

#### Growth is one number per strategy

Growth was originally modelled in two layers: four per-asset-class returns and
volatilities on `Assumptions` (`UsEquity`, `IntlEquity`, `GlobalEquity`,
`UsBonds`), and per-account weights over those classes, which the growth step
averaged every period. Picking "Moderate" therefore never set a return — it
selected a weighting recipe over four numbers that had to be kept true
separately, in order to derive three that could have been typed directly.

That layer was removed in #129, for two reasons.

**Nothing read it.** No tax, drawdown, RMD, dividend or rebalancing logic ever
branched on an asset class: the ordinary-versus-capital-gains split is keyed to
`AccountKind` and cost basis, and there is no rebalancing code at all. The
engine only ever consumed the weighted average, so the four numbers bought no
behaviour the three could not express.

**The blend was less honest than a portfolio-level figure.** `StochasticReturns`
drew each asset class independently, which implied portfolio standard
deviations of about 12.4 / 9.7 / 9.0 — roughly three points too narrow at the
aggressive end, because independent draws let equity diversify against equity.
Stating a whole-portfolio figure directly cannot make that mistake.

Two consequences worth knowing:

- **Strategies are perfectly correlated in Monte Carlo**, by one shared market
  shock per `(period, path)` scaled by each strategy's own sigma. Real
  portfolios of the same funds run about 0.95–0.99, so 1.0 is the better of the
  two approximations available without a correlation matrix, and it errs
  towards caution. Drawing strategies independently was measured at +7.5 points
  of success rate on the seed household — a household spanning two strategies
  diversifying against itself.
- **Volatility stays user-editable**, one figure per strategy, preserving what
  #52 established: the fan's width must not come from numbers nobody can see.

**Five tiers, described by a stock/bond mix.** The strategies run Very
Aggressive, Aggressive, Moderate, Conservative and Very Conservative, and the
shipped defaults (`presets::default_strategy_returns` / `_volatility`) are
whole-portfolio figures for 100/0, 80/20, 60/40, 40/60 and 20/80
(`presets::strategy_stock_share`). A projection never reads the mix — it is
said in a tooltip beside each tier in the Assumptions pane, from the same
preset — but a historical replay does, since it has no typed return to use
(see "Historical backtest"). The two `very_*` tiers came after the other
three: `AssumptionsWire` reads a three-key table through `StrategyRatesWire`,
keeps the three figures the plan carried and fills the two new ones from that
table's default. No saved account can name a tier that did not exist when it
was written, so this changes no saved plan's projection. Moving a saved plan
onto the current defaults is the user's choice: "Reset to defaults" in the
Assumptions pane rewrites all ten figures for the open scenario.

Old files still say `UsEquity` and friends; `model/legacy.rs` reads them, once,
through `AssumptionsWire` and `AllocationRefWire`, and nothing at simulate time
touches it. `AllocationRef::FixedRate` prices an account on its own nominal
rate instead of a strategy's — a savings rate, a CD ladder, or a blend the
named strategies don't describe.

#### The return is an arithmetic mean, not a compound rate

`Assumptions::strategy_returns` is the expected return of a **single year**, and
`StochasticReturns` uses it that way: each `(period, path)` draws one market
shock and *adds* `σ · shock` to the period mean, so the draws are symmetric
about the typed figure and their average is it. Periods are calendar years
and the return models draw a whole year's return, so no rescaling hides this.

A sequence of such years does not compound at that figure. The median of a
product of independent draws is `exp(E[ln(1+r)])`, and to second order
`E[ln(1+r)] ≈ ln(1+μ) − σ²/(2(1+μ)²)`. At the three-tier aggressive defaults
that preceded the five tiers (μ = 7.5%, σ = 15.5%) that is **6.4%** — over a
point below the 7.5% the deterministic projection compounds directly, because
the deterministic run reads the same number as a certainty and has no
variance to drag on it.

So the deterministic line is not the Monte Carlo median, and is not meant to
be: the two answer "what if every year is average" and "what does the middle
path do when years vary". The gap is variance drag, and it is the honest
consequence of having stated a volatility at all.

**What that is worth in dollars.** Measured on `presets::seed_plan` under
those three-tier defaults — 58
periods, 20,000 paths — the deterministic run ends at **$29.2M** while the
Monte Carlo median ends at **$6.6M** and the 10th percentile at zero. The
line is **4.4× the median**, on a plan whose probability of success is
**61%**. Drag alone explains less than half of that: at the aggressive
strategy's 7.5% against its 6.4% median CAGR, `(1.075/1.064)^58 ≈ 1.8×`. The
remaining 2.4× is spending: a portfolio being drawn on has a floor and no
ceiling above it, so a path that dips early depletes, *stays* at zero, and
no later good decade brings it back. Both numbers are true, about different
things, and a screen showing both has to say which is which (#144).

**And how it compares to the published studies.** Configured to the Trinity
study's setup — 4% inflation-adjusted withdrawal, 30 years, one 50/50
portfolio, no tax — the engine reports **85.7%** success at Trinity-era
return assumptions (7.7% nominal, 11.0% volatility, 3.1% inflation), against
the study's published ~95%; **71.5%** at the three-tier conservative defaults
of the time (5.9% / 9.0% / 3.0%); and **100%** at those same means with the volatility
taken out. The withdrawal-rate ladder at Trinity-era assumptions runs 3.0% →
97.5%, 3.5% → 93.4%, 4.0% → 85.7%, 4.5% → 75.3%, 5.0% → 62.0%.

Those are two different gaps. The **nine points** at matched assumptions are
i.i.d.-normal draws against historical sequences: real markets mean-revert
and the engine's do not, so it has no mechanism for recovering from a bad
decade, and it errs towards caution. The drop from there to 71.5% is not the
model at all — it is the shipped conservative return sitting about two points
of *real* return below what Trinity's historical window delivered. Neither is
a defect to fix. But anyone who has internalised "4% is 95% safe" will find
this app alarming for reasons that are modelling choices rather than facts
about their plan. (The comparison reconstructs the study's assumptions from
its published description. Nine points is the right order of magnitude for
i.i.d. against historical sequence, not a precise measurement of it.)

The historical replay closes the loop: the same setup replayed against the
bundled record (Shiller, 1871–2025, 50/50 stocks and 10-year Treasuries)
lasts 30 years in **120 of 126** complete windows, **95.2%** — the study's
figure, from the engine's own machinery. `tests/historical.rs` holds it.

Two alternatives were weighed and rejected:

- **Draw log-normally** — `(1+μ)·exp(σZ − σ²/2)` — so the median path compounds
  at μ. That changes the answer rather than the explanation, and it would move
  every saved plan's reported probability of success. `default_strategy_volatility`
  documents paying that cost once, deliberately, because the old number was
  *wrong*; the arithmetic convention is not wrong, only undocumented, and does
  not earn the same exception.
- **Treat the typed figure as geometric** and add `σ²/2` back before drawing.
  That quietly makes the aggressive strategy an 8.7% arithmetic mean while the
  pane says 7.5% — the exact opposite of the #52 rule that the fan's width must
  not come from numbers nobody can see.

The convention therefore stays arithmetic and the UI says so instead, in
three places (#132, #144):

- **At the input.** `src/lib/returns.ts` derives the implied median
  compounded rate and the implied real return, and `AssumptionsSection`
  prints both next to the figure they qualify.
- **At the chart.** `DETERMINISTIC_LINE_NOTE` (`charts/planData.ts`) names
  the net-worth line, under the legend on the Plan screen and above the same
  chart in the printable report — the two surfaces that draw that line, the
  report being the one that travels away from the Monte Carlo toggle. It is
  gated on `hasVolatility`: at σ = 0 the deterministic run *is* the median
  path and the sentence would be false.
- **At the year.** `medianGapNote` restates it as a measured multiple in the
  year inspector, under the percentile block, where that year's
  deterministic figure and its median path are already side by side. A
  median of zero is reported as depletion rather than divided by.

None of this is said near the success rate itself. The tile already reports
a count of paths ("61% · of 20,000 paths"), which is what it is about; the
number that needed qualifying is the one drawn as a single confident line.

### Contributions

#### Limits (`sim/contributions.rs`)

Statutory limits are granted **per person per year**, shared across a bucket of that person's accounts — not per account. Clamping per account let one person defer the elective-deferral limit once for each employer plan they hold, overstating the ending balance and understating taxable income (the same figure feeds the pre-tax deduction).

Two independent buckets, named directly by `Account::plan_type`: **employer plans** (401(k)/403(b)/TSP elective deferrals) and **IRAs** (traditional and Roth share one cap with each other). `PlanType::None` accounts — taxable brokerages — join no bucket. The bucket used to be *inferred* from whichever statutory figure the account's user-typed limit sat nearer, which mis-bucketed a 457(b) and any hand-typed figure near neither; the engine now owns the limits and reads the bucket from a field.

**The family HSA limit is the one household bucket (#150).** IRC 223(b)(5) gives a married couple one family-coverage limit ($9,000 for 2027) between them, not one each, so every `PlanType::HsaFamily` account in the plan draws on a single household figure (`TaxFigures::hsa_family_limit`), in plan account order like any other bucket. The $1,000 age-55 catch-up stays per person under either coverage and can only go into the owner's own HSA, so it is a per-person bucket beside the shared one, and an account spends its owner's catch-up first — the order that leaves the other spouse the most room. Two family HSAs both at `FederalMaximum` therefore give the first account the whole family figure and the second only its owner's catch-up, with a clamp warning. Coverage is a plan type rather than a field of its own because it *is* the choice of limit, and it means every HSA saved before it existed — `plan_type: Hsa` — is self-only, as it always was. Not modelled: the rule that one spouse's family coverage makes the other's self-only HSA family too; an account's coverage is taken as written. `hsa_family` carries a `serde(default)` of the 2026 figure so a `tax-figures.yaml` written before it still loads.

When a person's accounts collectively ask for more than the shared cap, room is handed out **in plan account order**: the first account listed fills first. The split is resolved **per period**, not once: salaries grow, limits index, and catch-up tiers turn on with age, so what fits is a function of the year. Clamp warnings are deduplicated by account and report the first period the clamp bit.

The figures come from `TaxFigures::contribution_limits` (see "Tax figures"), and `TaxFigures::annual_limit` indexes them forward from `tax_year` by the run's price level. The increase over the published figure rounds down to a step ($500 for most, $100 for the IRA catch-up) and is added to it (`presets::index_to`), so limits step the way the real schedule does and in `tax_year` each figure is used as written. Catch-up is automatic from the owner's `birth`: the age-50 tier, and the SECURE 2.0 tier that replaces it for the years they turn 60 through 63. The figures' `tax_year` is surfaced in the UI rather than implying they are live.

**The increase rounds, not the total (#303).** That is the rule (IRC 414(v)(2)(C)(i) for the catch-ups), and it matters for a figure that is off its step: the 60–63 catch-up is $11,250, and goes on to $11,750 and $12,250. Rounding the total made it $11,000 in 2026. A saved plan that contributes the maximum at 60–63 therefore has a limit $250 higher or lower in each of those years than it did — an exception to the upgrade rule, taken because the old figure was wrong. The increase is counted from the published figure and not from the statute's base quarter, so what had built up under a step by `tax_year` is forgotten and a limit can step later than the IRS's: Notice 2026-66 has $11,750 for 2027, where 3% inflation on the 2026 figures gives $11,250 until 2028.

**The 2026 Roth catch-up mandate is not modelled (#153).** From 2026, a
participant whose prior-year wages from the plan sponsor exceeded $150,000
(indexed; $155,000 for contributions made in 2027) must make catch-up contributions on a Roth basis (SECURE 2.0 §603).
Here, a `FederalMaximum` contribution to a `TraditionalPreTax` employer plan
deducts the whole catch-up, up to $8,500 a year or $11,750 at 60–63 per
affected person. That mis-times tax in both directions: the contribution year
is under-taxed, and the dollars land in a pre-tax balance that is later drawn
as ordinary income rather than a Roth balance that never is, so the error
follows the household into decumulation. It is bounded by the catch-up amount
and is a timing shift, not a loss.

It affects only a person over 50 earning above the threshold and contributing
at or near the maximum, so it was left as a stated gap. Building it also meets
two limits the model already documents: the test is on wages from *one
employer*, and there is no employer grouping (the same reason 415(c) is applied
per person), and a plan with no Roth option cannot take catch-up at all, which
needs a plan-features model. If it is built, the threshold is an annually
published figure and belongs in `TaxFigures`; the catch-up portion routes to a
Roth destination through the same by-kind lookup as `match_target()`, with a
warning shaped like `MatchUnallocated` where the owner has no Roth employer
account; and it changes projections for the plans it touches, so it takes the
usual measurement and release note.

#### Dated contributions (`sim/contributions.rs`)

An account's contributions are a **list of dated entries** (#78), each a `ContributionRule` over a `StreamBoundary` window — the vocabulary streams already had. `simulate` resolves every entry's boundaries once, up front, exactly as it does streams; an entry pinned to a person who has since been deleted contributes nothing and reports `ContributionBoundaryUnresolved` for its account. Per period each entry is prorated by `active`, its overlap with the period, and entries on one account sum before the clamp — so `contributions_by_account`, the clamp, and its warning stay per account and no consumer had to change.

**The owner's working share is no longer a gate on their own contributions.** It used to be applied implicitly to every account; now the entry's `end` is the single source of truth (a death before retirement cuts it short; see "The survivor transition"), and the migration writes `AtRetirement(owner)` as that end so an older plan projects identically. A spousal IRA on the working spouse's compensation, or an HSA under HDHP coverage, can therefore be written down by ending later; validation refuses that only for the plan types that need an employer (`EmployerPlan`, `Plan457b`, `SimpleIra`, `SepIra`), since those dollars come out of a paycheck.

`PercentOfSalary` is the mode with a trap. The salary it resolves against is already prorated to the months the owner worked, so an entry is scaled by `min(1, active / working_share)` — months of salary the entry covers over months of salary earned — not by `active` a second time, which would dock a partial retirement year twice. A full working year gives 1; an entry ending at retirement gives 1 in the retirement year; an entry starting in July of a full year gives ½; with no working months there is no salary for a percentage to be of, whatever owned income (a pension) the period holds. `FlatAmount` and `FederalMaximum` are simply the annual figure times `active`.

The **statutory cap is not prorated by the working share** either — only by the period length. The statute does not prorate a limit for a partial year of work, and an IRA funded after retirement needs a non-zero cap. The employer's contributions and the 415(c) cap keep the working share: both are bound to salary, and employer money for months not worked is not a thing.

Migration goes through `AccountWire` like every shape change before it: the tuple-shaped pre-#78 rule survives as a private `LegacyContributionRule` read only there, `SCHEMA_VERSION` is unchanged because nothing migrates behind it, and the dated list wins whenever present.

**Escalation (#79)** is two typed fields, each inside the one variant it belongs to — no generic schedule DSL, and nothing that can be written on a mode it does not mean anything for.

`PercentOfSalary::step_up` is 401(k) auto-escalation, the "10% now, up a point a year until 15%" a plan document literally says: `percent_in_period = min(cap, percent + points_per_year × whole_years_since(entry start))`. Whole years, because a plan escalates on an anniversary rather than continuously, and from the **entry's** resolved start rather than the plan's — so "open a Roth in 2029 at 5%, +1/yr" is 5% in 2029, not 5% plus the steps it never took. Validation refuses a step-up that cannot step: `points_per_year > 0` and `percent ≤ cap ≤ 1`, since a cap below the starting percentage is exactly the silent no-op a typed escalation must not become. Stepping *down* is not modelled, and `FederalMaximum` has no equivalent — the statutory table already indexes and steps up at 50 and 60.

`FlatAmount::growth` is the standing transfer the owner actually raises each year. It uses `growth_factor` from **plan** start, the same convention `CashFlowStream::annual_amount` follows: the amount is in simulation-start dollars, so `Inflation` means "holds what it buys today" whichever year the entry begins, rather than "holds what it buys in the entry's first year". The default is `GrowthRule::None` — the nominal transfer `FlatAmount` has always been — and `Fixed` is accepted by the model but not offered by the UI, as for streams.

Both fields are `#[serde(default)]` members of the struct variants #78 introduced, which is what makes escalation purely additive: a plan written with neither key loads as the unescalated rules it meant, and `SCHEMA_VERSION` does not move.

**The UI edits entries on the account** (#80–#82): contributions and the employer's own contributions live on the account card rather than in a separate pane, each entry carrying its own rule, window and escalation controls. One convention is display-only and deliberately not persisted — a flat amount can be typed per month or per year, but `AmountField` always reads and writes the **annual** figure, so the unit toggle is local component state and the schema stays one number per entry.

The demo household (#83) is the worked example of all three: the joint brokerage runs two overlapping entries that sum ($6,000/yr from plan start, plus $8,400/yr from January 2027), Alex's 401(k) steps up a point a year from 10% to 15%, and Alex's Roth IRA is an account with a zero balance and a `FederalMaximum` entry that does not open until 2029.

#### One-time contributions (`sim/period.rs`)

A house sale or an inheritance: money that arrives from outside the plan, once, into one account. It is deliberately **not** a `Contribution` with a one-month window. A contribution is paid out of household cash — `settle` subtracts it from the period's income, and a year whose income cannot cover it draws the difference from the portfolio — so a $350,000 sale entered that way would sell investments to fund itself and leave net worth roughly where it was. `OneTimeContribution` takes the employer match's shape instead. `deposit_one_time`, a step run right after `contribute`, adds the amount to the account's balance, and to its cost basis when the account is `Taxable`: these are after-tax dollars, and without basis a later withdrawal would tax them again as gain. It touches nothing else — not income, not tax, not `contributions`, not surplus — so the `income = outflow + surplus` identity is untouched, and `PeriodSnapshot::one_time_contributions` sits outside it beside `employer_match`.

**Only a brokerage or savings account can receive one.** Every other account caps what can go in each year, and a lump sum held to that cap would silently lose the rest, so validation refuses the combination rather than modelling a rollover. Anything the money carried with it — tax on a gain beyond the §121 exclusion, a mortgage paid off at closing, selling costs — is the household's to net out before typing the amount, and the card says so.

**The date is a `StreamBoundary`, narrowed by validation.** A specific month, or someone's retirement, age or death, so "sell when we retire" moves with the retirement date, in the What-if sandbox too. `PlanStart` is refused: the start moves forward at every refresh, past money the refreshed balances already hold, and the same sum would land again — the class of problem the `PlanStart` pin in `refresh.rs` exists for. `PlanEnd` is refused because the horizon is exclusive and nothing lands there. A month outside `[start, horizon)` is never deposited and raises no warning, since before the start is exactly where a sale ends up once it has happened and the balances holding it are refreshed; the editor says so in words, and the Refresh screen names any entry a new start is about to move past.

**The amount follows the stream convention.** Under `GrowthRule::Inflation` it is in start dollars — "what we would net if we sold today" — grown by `growth_factor` to the start of the period it lands in. `None` is the exact nominal figure. New entries default to `Inflation`, unlike `FlatAmount`'s `None`: a standing transfer is a fixed number of dollars, but a sale years away is estimated from what the house would fetch now. Being a start-dollar figure, it is listed on the Refresh screen as a rate to keep, grow or retype (`RateTarget::OneTimeContribution`).

**It is scenario policy.** Selling the house is a choice one branch makes and another does not, so the list lives on `AccountPolicy` beside the recurring entries — `#[serde(default)]`, so every household file written before it loads unchanged and `SCHEMA_VERSION` does not move.

**The engine says what landed when.** `Projection::one_time` lists each deposit — account, entry, name, period, nominal amount — so the year inspector (which shows it beside market growth, the other figure that explains net worth without passing through household cash), the cash-flow notes and the CSV export never re-derive which year a retirement-dated sale falls in.

**Names, and the #78 decision they reverse.** A one-time entry carries a `name`, because "$350,000 in April 2042" says when and how much but never why. Recurring entries gained an optional `name` at the same time. They were deliberately left unnamed when #78 dated them — a name would be one more thing to keep true after the dates change — but the legend still derives the rule and window and shows a name beside them rather than instead of them, so a name only ever says what the entry is for and moving its dates cannot make it wrong.

**Known omissions.** The asset the money came from is not modelled before it is sold, so net worth jumps in the year a sale lands against a scenario that never counted the house; compare such scenarios on probability of success and depletion rather than on net worth. Modelling the house itself — in net worth, with its basis, the §121 exclusion and its mortgage — needs an illiquid asset container the drawdown cannot reach (see "Where the current design pushes back"), and its sale event should deposit through this path. The demo household's *Sell the house at retirement* scenario is the worked example, and its 2027 brokerage transfer is named *Car paid off*.

#### Employer contributions (`sim/contributions.rs`)

An employer's formula has **two parts, and only one of them is a match**. `nonelective_percent` is paid on salary alone — safe-harbor non-elective or profit-sharing money, which a plan document pays whether or not the employee defers a cent — and the `tiers` are matched against what the employee did defer. The employer's fraction of salary is the sum, and either part may be zero: a plan that adds 10% of pay and matches nothing is `{nonelective_percent: 0.10, tiers: []}`, which is why validation rejects an empty tier list only when the non-elective share is zero too. Both are bound to salary, which is already prorated to the months the owner worked, so both stop when the paychecks do.

The non-elective share is #160. Before it, the only employer contribution was a match, and a plan that pays regardless could be approximated only by matching 100% of whatever the employee happened to defer — which tracks the deferral rather than salary, so it collapses to zero when the employee stops deferring and is wrong at every other deferral. A safe-harbor non-elective is an ordinary plan design, not an edge case, and the approximation understated employer money for the whole accumulation horizon.

Tiers apply in order, each consuming the employee's deferral percentage until it runs out: `[{3%, 100%}, {2%, 50%}]` on an 8% deferral pays 3% + 1% = 4% of salary. The gate is the **person's** deferral percentage across all their employer plans, derived from what actually went in post-clamp — so a `FlatAmount` or `FederalMaximum` contribution still produces an effective percentage, and splitting deferrals between a Roth and a traditional 401(k) at one employer still earns one match on the combined figure.

The formula is deliberately **undated**, unlike a contribution entry. An employer that changes its formula is re-entered rather than scheduled: a dated employer entry is a second window system, a migration and a busier account card, bought for a timing difference of at most a year of one part of one salary.

Employer dollars are **not** held to the employee elective-deferral limit — applying it to them would silently destroy most of the match, which is the failure mode this exists to prevent. They are held to the 415(c) annual-additions cap instead, shared with the employee's own deferrals, and only the employer's share gives way when it binds. 415(c) is statutorily per employer plan; with no employer grouping in the model it is applied per person, which is the stricter reading.

`MatchDestination` selects *which account receives the money*, not just a label: `AccountKind` is what the tax and drawdown paths read, so pre-tax dollars parked in a Roth account would be withdrawn untaxed. The declared account is preferred when its kind already agrees; otherwise the owner's first other employer-plan account of that kind takes it, and a `MatchUnallocated` warning fires when there is none — a Roth deferral account plus a pre-tax match account is how a real statement splits the two sources.

That rule is the default, not the only road (#175). `deposit_into` names the receiving account outright, for the two cases plan order gets wrong: an employer that keeps its money in a contract of its own, the same kind as the employee's (TIAA's separate employer and employee contracts), and a pre-tax match on a Roth deferral when an old employer's 401(k) is listed ahead of the current one. Naming an account never changes the tax treatment — validation holds it to the owner's `EmployerPlan` accounts of the kind `destination` names — so it moves dollars between balances and nothing else. `None` resolves exactly as before, which is what keeps a saved plan projecting identically. A named account that is deleted, or changed so that it can't take the money, reverts to `None` in every scenario (see "When an account changes").

Employer money never passes through household cash, so it is `PeriodSnapshot::employer_match` rather than part of `contributions` — folding it in would break the `income = outflow + surplus` identity that `tests/properties.rs` pins.

**It is not part of salary either, and that decides its tax.** Pre-tax employer money is left out of `base_income` altogether: it is not income when contributed (Pub 525), and only the household's own deposits are deducted. Roth employer money is income in the year it is allocated (Notice 2024-2, Q&A L-2), so `PlannedFlows::roth_employer_contributions` is added to ordinary income outside the clamp that stops deferrals exceeding pay, and the household pays that tax out of its cash. Before #219 the engine deducted pre-tax employer money from salary and never taxed the Roth kind, understating working-year tax and MAGI by the whole employer figure. A saved plan with an employer contribution therefore projects differently after it — one of the exceptions to the upgrade rule, taken because the old figure was wrong.

### Taxes: bracket indexing (`strategies/tax.rs`)

`BracketTax` carries the run's `PriceLevel` and indexes its dollar figures forward by `PriceLevel::over_calendar_years` — `(1 + inflation)^years` at the plan's one rate. The federal figures index from their own `TaxFigures::tax_year` — `federal_years_at_start + period`, so a plan starting in 2027 on 2026 figures is taxed on 2026's table grown a year — exactly as the contribution limits do (#135). The state schedule is the plan's own and has no tax year, so it indexes from period 0. Without indexing, a household with flat *real* income drifted into ever-higher *nominal* brackets against a standard deduction that never grew, which was the largest numerical error the month/year audit found: bracket creep alone pushed the seed plan's effective rate from 17.7% to 27.6% over the projection (#105).

The federal ordinary brackets, the standard deduction and the capital-gains brackets floor to a $25 increment as they index (`indexed_federal_amount`/`indexed_federal_brackets`), so a table steps the way the real statutory schedule does rather than drifting continuously — the same intent as the contribution limits' steps. $25, not the $50 the IRS uses for a joint return: every built-in federal figure is an exact multiple of $25 for *both* filing statuses (Married figures split evenly at $50; Single figures — `$52,025`, `$208,325` for 2027 — are the real published thresholds and only divide evenly at $25). Flooring to $50 would clip those the moment indexing started. In the figures' own tax year the value is returned untouched, so the table a user typed is the table in force.

The state schedule (`StateTaxProfile`) indexes too, by the raw compounding factor with **no floor** (`scaled_state_amount`/`scaled_state_brackets`). State figures are approximate presets (`state_tax_data`) or a user's own hand-edited numbers, not a table with a known statutory rounding rule — California's real `$11,456` first rung is not a multiple of any round increment, and flooring it to an invented one would clip it the same way a $50 federal floor would have. A per-state flag to disable indexing (some states do not index) is out of scope.

**Each period's tables are built once.** The indexed deductions and schedules depend on the period and not on the income, and the drawdown's gross-up calls `tax` many times in each year with a shortfall, on every Monte Carlo path. So `BracketTax` builds a period's tables the first time the period is taxed and keeps them (`PeriodTables`, one `OnceLock` per period, shared by the paths running in parallel). It keeps `STORED_PERIODS` of them, more than any lifetime; a later period is taxed the same way from tables built for that call. Its fields are private so that nothing can change the figures after a table has been built from them — a different price level or filing status is a different `BracketTax`. Anything added to the calculation that depends only on the period belongs in the tables (#220).

**How one period's federal tax is assembled.** Realized gains count toward Social Security provisional income (Pub 915 Worksheet 1 line 3 is *all* other income in AGI, not ordinary income alone), so the benefit's taxable share is computed on `ordinary + capital_gains`. The standard deduction then comes off **total** income — ordinary plus taxable Social Security plus gains — as Form 1040 line 15 does, and the gain actually taxed is bounded by what is left: `gains_taxed = min(gains, taxable_income)`, the ordinary remainder being `taxable_income - gains_taxed`. So a deduction that ordinary income cannot absorb is not lost; it shelters gain, and a household with no ordinary income and $200,000 of gains is taxed on $167,800, not $200,000. The gain is then stacked on the ordinary remainder through the LTCG schedule, which is the Qualified Dividends and Capital Gain Tax Worksheet's own order. When ordinary income already reaches the deduction this is identical to subtracting the deduction from ordinary income alone, which is why the error went unseen for households that draw pre-tax money or a salary (#142). The state base was already `ordinary + capital_gains` against the state deduction and is unchanged.

**An HSA contribution is deducted from the whole of ordinary income, a 401(k) deferral only from pay (#233).** A deferral comes out of a paycheck, so `base_income` never lets deferrals take pay below zero: a household deferring more than it earns shelters nothing else. An HSA deduction asks for no earned income (Pub 969; an adjustment to gross income, IRC 62(a)(19)), so it comes off withdrawals, interest and required distributions too. `PlannedFlows::hsa_contributions` holds that part, and the clamp stops at minus it. `IncomeBreakdown::ordinary` can therefore be **below zero** going into `withdraw`: that is the deduction still unused, and the first dollars the drawdown adds use it up. Each rule then takes it where its own form does:

- *Taxable income*: one floor at zero, after gains, taxable Social Security and the standard deduction are in. So an unused HSA deduction shelters gain, like an unused standard deduction.
- *Taxable Social Security*: off other income **plus half the benefit** (Pub 915 Worksheet 1), not off other income alone.
- *State base*: off ordinary income plus gains, as for a wage earner. California and New Jersey give no HSA deduction; no profile says so, for a wage earner or a retiree.
- *MAGI*: `aca_magi` stays signed, because what is below zero is room a MAGI target can still fill. The snapshot reports at least zero (Form 8962 line 3).
- *Early-withdrawal penalty*: untouched. It is 10% of the distribution, before any adjustment.

A contribution larger than the year's income is possible — a year lived on savings — and the excess is lost; nothing carries to another year. The app has no employer money into an HSA. If it gains some, it belongs in neither income nor the deduction, like other pre-tax employer money. Before #233 the clamp held HSA money to pay as well, so a saved plan that pays into an HSA in a year with little pay or pension shows less tax after it — another exception to the upgrade rule, taken because the old figure was wrong.

**The standard deduction has an age dimension (#143).** Each filer who has attained 65 by the end of the tax year adds the additional standard deduction (IRC 63(f)) to the base one: $1,700 each on a joint return and $2,100 on a Single one for 2027, so a couple both 65+ deduct $36,600 and a Single filer $18,700. The dollar amounts are published annually and so live in `TaxFigures::federal.additional_standard_deduction_65` (`ByFilingStatus`, per person), indexed and floored on their own like the base; the age itself is statute and is `SENIOR_AGE` in `strategies/tax.rs`. A `tax-figures.yaml` written before the figure existed still loads, taking the published 2026 amounts through a `serde(default)` — the alternative is a file that fails to parse and drops every figure the user edited back to the built-ins.

`BracketTax` therefore has to know who is on the return: it carries `start_year` and the `filer_birth_years` of the people it files for, the same plumbing the inflation rate needed in #105. Age is the age *attained during* the calendar year (`year - birth year`), the rule the catch-up contributions already use, so a filer takes the amount for the whole of the year they turn 65. At most one amount per signer is taken — two on a joint return, one otherwise — because the filing status is an assumption, not derived from how many people the plan lists. `tax_model` in `lib.rs` hands the household's `BracketTax` everyone, which is right through the year of the first death (the survivor still files jointly that year), and the survivor's Single one only the people who outlive that death. The decedent's birth year does not follow the household onto the Single return, and the Single figure is the larger per head. Not modelled: the extra amount for blindness, and a spouse a joint-filing plan does not list, whose age is unknown and so contributes nothing.

**The 3.8% net investment income tax is not modelled (#221).** IRC §1411 adds 3.8% to the smaller of net investment income, such as dividends and capital gains, and the amount by which MAGI is over the threshold: $250,000 for married filing jointly or a qualifying widow(er), $125,000 for married filing separately, and $200,000 for single or head of household. The thresholds are set in statute and are not indexed for inflation, so a long projection can cross them on ordinary income. The engine does not apply it, and `TaxFigures` has no field for it. The size is from a rough trial, not a calculation: on the example household and three demo plans, with and without a 1.5% dividend yield, counting capital gains and dividends but not savings interest, the extra tax in retirement was at most about $640 a year in today's dollars, and the chance of success at most 0.4 points lower. Large brokerage gains push MAGI over the threshold and make the tax matter more. It was left out because the trial found it small for the plans this app is usually used for, and because the thresholds have no annual publication, so under the rule that such law stays in code they would live in the engine, not in `TaxFigures`.

**The OBBBA senior deduction is deliberately not modelled.** The One Big Beautiful Bill Act added $6,000 per person 65+ ($12,000 joint), but for tax years 2025–2028 only, not indexed, and phasing out at 6% of MAGI over $75,000 single / $150,000 joint. It would put a sunset and a phase-out into `TaxFigures` to serve a four-year window that has closed before the retired years of a household whose 65th birthdays fall in the 2040s, which is what this app's plans are typically about. The cost of leaving it out is stated rather than hidden: a household already 65+ in 2025–2028 pays $1,800–$3,650 a year more in those years than the law asks, and nobody else is affected. Revisit only if the window is extended.

**Deliberately not indexed:** the Social Security provisional-income thresholds (`social_security_thresholds` in `strategies/tax.rs`) — fixed by statute, unchanged since 1993. Both of `SurvivorTax`'s `BracketTax`es carry the same `inflation` and figures, so indexing runs identically on either side of the filing-status switch.

### Early withdrawal (`sim/early_access.rs`)

Money taken out of a retirement account before the owner may take it freely costs more, and the engine did not charge it until the drawdown order arrived: any plan retiring before 59½ drew pre-tax dollars for free and projected better than it should. Two rules, asked separately because the statute asks them separately:

- **Non-qualified.** A Roth's *earnings* drawn before 59½ are ordinary income. Nothing short of the age exempts them, the Rule of 55 included. Contributions — `Account::cost_basis` on a Roth — come back untaxed at any age: a Roth IRA pays them out first, a Roth employer plan pro rata, and a blank figure reads as zero, so the whole balance is earnings. The five-year clock is not modelled.
- **Penalized.** The 10% additional tax of IRC §72(t), on pre-tax dollars and on non-qualified Roth earnings. It has exemptions the income tax does not: a 457(b) is never subject to it, and the **Rule of 55** frees an employer plan whose owner separates from service in or after the calendar year they turn 55.

The Rule of 55 is **opt-in per account** (`Account::rule_of_55`) and checked rather than taken on trust — the model cannot tell which employer an account came from, so the election says "this one", and the engine verifies the account is a `PlanType::EmployerPlan` and that the owner's `retirement` falls in or after that year. An election that does not hold is reported as `Rule55Ineligible` with its reason and **not** honoured; a mistyped retirement date should not quietly waive a penalty. A rollover into an IRA loses the exemption, which is why `PlanType::Ira` never qualifies.

Each rule resolves once per run to the month it stops applying — an `EarlyAccess` on each `AccountState` — and `mark_early_access` turns it into a share of each period, so a period straddling the month is split at it on the same assumption every proration makes: that a year's withdrawals are spread evenly through it. A strategy drawing for only part of a period narrows the share to its own months, which is how the phase beginning at 59½ avoids the penalty in the year of the birthday.

The penalty is charged **inside the gross-up but outside the `TaxModel`**: it is a flat 10% of a known amount, so it never interacts with the brackets, no `TaxModel` impl has to know about it, and `PeriodSnapshot::early_withdrawal_penalty` is an exact share of the bill rather than an allocation. Because it is linear in the draw, the fixed point converges exactly as before.

Out of scope, and each a place a plan would read better than reality: 72(t)/SEPP, the public-safety age-50 rule, the SIMPLE IRA's 25% first-two-years rule, the Roth five-year clock, state additional taxes, and HSA non-medical withdrawals — which `AccountKind::Hsa` already assumes do not happen.

### Required minimum distributions (`sim/required_distributions.rs`)

Every other outflow is demand-driven — `DrawdownStrategy::withdraw` is only reached when a period's cash is negative. A retiree whose Social Security and pension cover their spending would therefore never touch a seven-figure 401(k), and the plan would show a tax bill that never arrives. RMDs are the one step that moves money because the calendar says so, which is why they are a **step** rather than a strategy impl.

`presets::rmd_age` is the SECURE 2.0 birth-year lookup (73 for 1951–1959, 75 for 1960 and later; 72 for cohorts already distributing) and `presets::uniform_lifetime_divisor` is the IRS Uniform Lifetime Table. Neither goes through `index_to` — one is an age and the other a mortality divisor, and indexing them with inflation would be a quiet, plausible-looking error next to the dollar figures that *do* index.

The conventions, each a choice: age *attained during* the calendar year, matching the statute and the catch-up precedent; the **prior period's closing balance** as the stand-in for the prior 31 December balance, which means the first projection period takes nothing (there is no prior); `TraditionalPreTax` only, since Roth accounts have no lifetime RMD; and one figure per owner over their aggregate pre-tax balance, satisfied **pro rata** across their accounts — the model has no IRA-versus-401(k) grouping, so pro rata is the simplification that leaves the portfolio's shape undisturbed and does not depend on listing order. A deceased owner keeps distributing on their own schedule: wrong in detail, but the alternative is an inherited pre-tax balance compounding untaxed to the end of the projection. Beneficiary RMDs, the 25% excise tax, QCDs and IRMAA are deliberately out of scope.

**Reinvestment does not honour `sweep_surplus_from`, and that is the point.** For ordinary surplus the boundary is harmless: un-swept surplus is income that never entered an account, so leaving it out changes no balance. A distribution is the opposite case — the money has already left the pre-tax balance, and with nothing to receive it net worth would fall by the full distribution every year and the engine would report destroyed wealth as a failing plan. So the forced share is redeposited unconditionally into the reinvestment account — `reinvest_into`, or the first `Taxable` or `Savings` account when that is unset — basis *and* balance: these are after-tax dollars, and skipping the basis taxes them again as gain. It is capped at the period's surplus, because RMD dollars fund spending like any other income. With nowhere to put the money, `RequiredDistributionUnallocated` says so — a louder warning than `SurplusUnallocated` for a materially worse outcome.

Because the distribution enters `base_income` before `settle` runs, it is taxed in the same single pass as everything else: it stacks on the household's real marginal rate and drags Social Security into taxability. That is the whole finding RMDs exist to surface, and it is only expressible because #54 landed first. In a shortfall year the distribution counts as cash *toward* the need rather than being taken on top of it, so the household draws `max(need, RMD)` and not their sum.

Downstream, `PeriodSnapshot::required_distributions` is the forced share of `withdrawals`, not an addition to it. The Plan screen's year inspector breaks it out beneath Withdrawals, and `cashFlowSummary` subtracts it before testing for the retirement crossover — otherwise the year an owner turns 73 would read as the year they started living off their portfolio, for a household that changed nothing.

### Social Security (`model/social_security.rs`)

A benefit is the PIA from the user's statement plus a claiming age, resolved
into a plain income stream by `to_stream` so the sim loop never knows Social
Security exists. `adjustment_factor` is SSA's graduated schedule — +2/3 of 1%
per month delayed past FRA, −5/9 of 1% for each of the first 36 months early
and −5/12 of 1% beyond that — and it works in **months**, not years.

That matters because full retirement age is not a whole number of years for
everyone. The 1983 amendments raised it from 65 to 67 in two-month steps, so
births in 1938–1942 and 1955–1959 land mid-year: someone born in 1957 reaches
FRA at 66 years 6 months. Until #149 the field was a `u8`, which gave those
cohorts no way to enter their own age — rounding to 66 overstated a benefit
claimed at 62 by 3.4%, rounding to 67 understated it by 3.6%, for life, on one
of the largest levers the app has.

`FullRetirementAge` therefore carries years *and* months, and
`full_retirement_age` is an `Option`: `None` takes
`FullRetirementAge::for_birth_year`, the published table, from the birth month
already on `Person`. This is the same shape of birth-year lookup as
`presets::rmd_age` and lives in code for the same reason — fixed law with no
annual publication. Deriving it removes an input rather than adding one, which
is also how the wrong value stops being enterable in the first place; `Some` is
kept as an override for a user whose statement says something else.

The `Option` is what preserves the upgrade invariant. Every plan saved before
#149 wrote the field out, so its whole-year scalar deserializes (through
`FullRetirementAgeWire`, the same hand-written-`Deserialize` idiom as
`AllocationRef`) to N years and **zero** months — exactly the age it was
already projected with. Only a new benefit, or one the user clears the
override on, picks up the corrected table.

**Spousal benefits are not modelled (#152).** A lower earner is entitled to up
to 50% of the higher earner's PIA, payable while both are alive, and the engine
produces none of it: each `SocialSecurityBenefit` carries its
own person's `benefit_at_fra`, and `survivor::social_security_streams`
handles only the *survivor* case. The gap is silent rather than wrong. The
input is typed by hand, so a user who enters what the person will actually
receive, top-up included, gets the right answer, and the field's tooltip says
so. The workaround is exact for a spouse claiming at their full retirement age
and approximate otherwise, because the top-up is reduced on its own schedule
(25/36 of 1% a month for the first 36 months early, then 5/12 of 1%, measured
from the *spouse's* FRA), earns no delayed retirement credits, and is not
payable until the higher earner has filed, while `adjustment_factor` treats the
whole figure as an own-record benefit.

A model would have to get every one of those right, since a confident number
that is subtly wrong is worse than a gap the user has been told about, and it
would need what the schema has no room for: one person's benefit depending on
another's record. It was weighed and not built, because it moves only a
household whose lower earner's own benefit is under half the other's, and the
survivor path has the same shape. If it is ever built, design the two together.
A `SimWarning` for an unequal pair was considered and dropped: the engine
cannot tell a deliberate small benefit from a forgotten top-up, so it would
fire on plans that are right.

**The earnings test is not modelled (#237).** Before full retirement age SSA
withholds $1 of benefits for every $2 of earnings over an annual exempt amount,
and $1 for every $3 over a higher one in the year that age is reached (20 CFR
404.430); the engine pays the full benefit beside a salary. It affects anyone
paid a benefit before full retirement age while still working, including a
survivor, whose benefit the engine can start at 60 with no claiming age entered
(`survivor::social_security_streams`). For most people it is mostly timing:
months withheld are taken out of the early-claiming reduction once the person
reaches full retirement age (404.412), so the benefit is higher from then on,
though it can take until about 81 to come out even. A survivor whose benefit is
already capped because the person who died claimed early (rule 3 under "The
survivor transition") may get none of it back. The app therefore overstates
income before full retirement age, and usually understates it after.

**An assumed cut** (`Assumptions::social_security_reduction`) is the
trust-fund-depletion question: from a month on, every benefit pays a share
of what it otherwise would, for life. It is scenario policy, not a household
fact — a what-if about the law — so "cut" and "no cut" are two scenarios of
one household. It cannot be folded into `to_stream`, because a stream has one
amount and the cut changes it mid-life, so it is applied where the survivor
expense step-down is: `accrue_streams` splits a Social Security stream's
active window at the cut month and scales the part after it. Survivor
benefits are Social Security streams too, so they are cut alike, and
`ss_income` is summed from the same amount, so the taxable share falls with
it. The COLA keeps compounding on the reduced benefit. In a historical replay
that COLA follows the era's prices (see "The price level"). `None` — the default,
and what every older plan loads as — leaves the arithmetic untouched. The
Trustees' depletion year and payable share are a republished projection, not
law, so they live in the frontend (`lib/socialSecurity.ts`) as the prefill
for the setting and the start of the What-if knob's cut, never as an engine
default.

### Pre-Medicare healthcare is exogenous (#147)

Healthcare is an ordinary `General` expense stream; the engine has no concept of it. In reality a pre-Medicare household's ACA premium tax credit is a function of that year's modified AGI, and MAGI is something the drawdown controls: a Roth withdrawal adds nothing, a traditional withdrawal adds all of it, a taxable withdrawal adds only the realised gain. The engine does not model the loop, so the premium a user types is fixed whatever the drawdown does, and **two phased stacks that differ only in whether they spend Roth or traditional first are equivalent on this dimension when in life they are not.** A MAGI-target phase (#187) lets a household *hold* MAGI where the credit needs it, but the premium is still the figure they typed. A user is expected to work the subsidy out for the years in question and enter the net premium; the Spending pane says so beside the expense list, and the README lists it among the known gaps.

What the app does show is the input to that calculation. `PeriodSnapshot::magi` (#186) is the year's MAGI on the ACA definition (IRC 36B(d)(2)(B)): the period's *settled* income, after the drawdown, as `ordinary + capital_gains + social_security`. That is AGI plus the Social Security that is not in gross income, so the benefit counts **whole**, where the tax model brackets only its taxable part, and `untaxed` (Roth draws, returned basis) counts for nothing. It is never below zero. `WithdrawalResult::income` is what carries the settled breakdown out of the drawdown; it is `base` when nothing was drawn, so `settle` never asks whether a draw happened. It is a nominal flow, computed once, so it is deflated by `deflator` like the rest, and Monte Carlo paths and historical cohorts carry it unread. The year inspector, the data table and the CSV label it "MAGI (ACA)".

It is deliberately *one* definition. IRMAA's MAGI is a different figure (AGI plus tax-exempt interest, without untaxed Social Security, looked back two years) and matters only after 65, so it is not offered. Tax-exempt interest and excluded foreign income, the other ACA add-backs, are not modelled because the engine has neither.

What is still not modelled is everything past the readout: the premium tax credit, the federal poverty line it is tested against (a new yearly `TaxFigures` figure and its publication test, #154), the applicable-percentage table, and a MAGI-linked health-insurance stream. The premium stays an exogenous expense, so the loop is open: the user can now *see* that two withdrawal orders differ in MAGI, but the engine still prices them the same. Whichever of those is built, the subsidy is an income-tested rule and meets the gross-up problem in "Where the current design pushes back" (3) first.

### Taxable dividends (#148)

A real broad-index brokerage account distributes part of its return every year as qualified dividends, taxed as they arrive. `Assumptions::dividend_yield` models that: `accrue_dividends` pays the yield on each `Taxable` balance before `settle`, adds it to the account's cost basis, and puts it in `base_income` as `capital_gains`, so it is taxed on the LTCG schedule, stacks under any gain the period's withdrawal realizes, and counts toward Social Security provisional income. The dividend is part of the total return rather than an addition to it: `grow` subtracts it before applying the period's whole return, so a balance reaches exactly where it would without the step, for any pattern of flows, and only basis and tax differ. The cost is the time value of paying the tax every year instead of at sale, since the basis step-up hands most of it back on withdrawal.

One figure for every taxable account, not one per strategy — the effect is small and a second table would be precision nobody can supply — and it is not drawn per Monte Carlo path: a bad year lowers the price return, not the dividend. Bond interest held in a taxable account is ordinary income in life; the model treats all of the yield as qualified.

Measured on the committed demo scenarios before shipping, a 1.3% yield costs the equivalent of 0.16–0.20% a year of return on taxable accounts (0.27–0.32% at 2%), and moves Monte Carlo success by under half a point. A brokerage-funded early retiree in the 0% gains band loses about 0.07% a year; one in the 15% band, 0.19%. A new plan starts at 1.3% (`presets::default_assumptions`); a plan saved before the field existed loads at 0.0, which is the old fully-deferred behaviour bit for bit — the same split `social_security_cola` makes. The committed demo scenarios are held at 0.0 for the same reason, so the golden projections keep pinning what an upgrade does to a saved plan.

### Surplus has two regimes (`Assumptions::sweep_surplus_from`)

A period's leftover cash is one arithmetic result standing for two different quantities, and the boolean this replaced (#50) could only be right about one of them at a time.

**While the household is working, surplus is current spending.** This app takes savings as the input and lets spending fall out as the residual: contributions are budgeted exactly and typed in, the grocery bill is not, and nothing in the engine throttles a contribution for affordability. A plan with no expense streams is therefore not missing data — its working-phase surplus *is* the household budget, and sweeping it into a brokerage would invent wealth out of money already spent. **In retirement it is real**: income is largely fixed, spending is the thing being modelled, and leftover cash genuinely is reinvested — so not sweeping it understates the portfolio for every retirement year.

`Option<StreamBoundary>` states the split with no new vocabulary: `None` never sweeps, `Some(PlanStart)` always does, `Some(AtRetirement(p))` names *whose* retirement divides them — which a household with staggered dates has to answer, and a phase flag could not. `resolve_boundary` already turns any of them into a month; the sweep begins with the first period that *starts* on or after it, so a retirement landing mid-period does not bank the part of that period the household was still earning through. An unresolvable boundary (a deleted person) falls back to never, loudly, via `SweepBoundaryUnresolved` — the alternative fallback would quietly pour decades of working-phase spending into the portfolio. Where the swept money lands is `reinvest_into`: an explicit account, or the first `Taxable` or `Savings` account in plan order when unset (#58). With more than one such account, naming one keeps "which account" from being an accident of listing order, and it changes how the money grows and what later withdrawals cost in tax.

The rejected alternative is asking for a full budget so the residual disappears. It demands budgeting work this tool deliberately does not ask for, in order to recover a number the engine already derives — and that number has a better use. `lib/currentSpending.ts` reads it back off the last full working period as the seed for the retirement expense stream, deflated to today's dollars, which turns the one input a projection cannot do without into a prefilled figure. It holds only if every dollar the household saves is modelled here, since the engine cannot tell unmodelled saving from spending; the UI carries that caveat wherever the number appears, and the same working/retired split renames the year inspector's surplus row.

### Plan horizon (`Plan::end_month`)

The projection runs to `max` over every person's `month_at_age(life_expectancy_age)` — the last survivor, not a single household age. `StreamBoundary::AtDeath(person)` resolves against that person's own figure. The household-wide `Assumptions::plan_end_age` it replaced survives only as the deserialization fallback for plans written before per-person expectancy existed, resolved in `Plan`'s custom `Deserialize` via `PersonWire`. The last period is the calendar year that month falls in and runs to its December — see "The final period runs to December" under Time conventions.

### The survivor transition (`sim/survivor.rs`)

Mortality here is an assumption (`Person::life_expectancy_age`), not a draw, so the first death is a known month before the loop starts — which is what lets the tax model precompute when filing status changes instead of threading household state through the loop. `Plan::first_death` is the first death *that leaves someone behind*: `None` for a one-person plan, and also when everyone's expectancy lands in the same month, since nothing transitions with no survivor.

Almost everything the transition does is expressed as `CashFlowStream`s the main loop already runs, so it adds **no branch to the simulation loop**. Two things cannot be: the expense step-down (a per-period factor) and the filing-status change (a `TaxModel`).

**A death before retirement** (#234). Someone whose `life_expectancy_age` falls before their retirement stops earning and saving in the month they die, prorated in that year. That covers income they own that ends `AtRetirement` of themselves, every recurring contribution into an account they own, however long the entry was to run, and their working share (`Person::work_end`), which bounds the employer match and the 415(c) cap. `AtRetirement` still means the retirement date everywhere else, so spending, anyone else's pay, a drawdown phase or the sweep tied to it keep that date. Four things are left alone. Pay with any other end (a date, an age, a death, the plan's end) runs as typed, though nothing is saved out of it after the death and the year of the death is figured on the pay up to it. One-time contributions still land. A survivor percentage has its own rule, below. And someone who dies at or after their retirement keeps every window as written, a contribution with no end included. It all resolves in `sim/planning.rs`, once per run.

**Social Security.** The household stops drawing two benefits, and the survivor draws the larger of their own and a widow(er)'s benefit on the decedent's record. That benefit is SSA's figure, not the decedent's own check (#171). `widow_benefit` applies SSA's three rules in SSA's order:

1. **The original benefit** (POMS RS 00615.301, .706): the decedent's PIA, plus the delayed credits they earned. Credits count by their claim if they claimed late, or up to but not including the death month if they died past FRA without claiming.
2. **The age reduction** (Handbook §724): up to 28.5% off, spread over the months from 60 to the survivor's *survivor* FRA. That table runs two birth years behind the retirement one (`FullRetirementAge::survivor_for_birth_year`).
3. **RIB-LIM** (POMS RS 00615.320): a decedent who claimed before FRA leaves no more than the larger of their reduced benefit and 82.5% of PIA. Since the age reduction comes first, at survivor FRA the 82.5% acts as a floor under the early claimer's reduced check.

A decedent counts as having claimed only if their claiming month came before the death. Rule 3 is the one a household dying in its 80s meets. Rules 1 and 2 matter for an early death or a survivor widowed young. Every case was checked against values derived independently from SSA's rules in #145.

**Several entries for one person** (#225) are read as parts of that person's one earnings record, so they add up on both sides of the comparison. While both people are alive each entry is paid from its own claiming month. From the first death:

- **The survivor's side** is the sum of the entries they have claimed so far. One still to come joins in its own month, and the comparison is made again then. From the first month their total is the larger they draw it instead of the widow(er)'s benefit. Their side only grows and the other is fixed, so they switch at most once.
- **The decedent's side** is one widow(er)'s benefit on the total. Rule 1 is per entry, since each has its own claiming age. Rule 2 takes one share off everything. Rule 3 compares totals over the entries that had been claimed: what the decedent was being paid, against 82.5% of the PIA behind it. Applied entry by entry, the floor would lift an early entry on top of a full one and leave more than the decedent ever drew. An entry not claimed by the death leaves its PIA and credits, outside rule 3.
- **Each entry keeps its own COLA** after the death, as its own stream, and no rate is averaged. Entries alike in rate and dates run as one stream, so a benefit typed in two halves projects as the single one it is.

The engine cannot tell a split record from a spousal top-up typed beside a person's own benefit, and assumes the first. A top-up is not inherited and stops at the spouse's death, but counting it changes nothing: it brings a person to at most half their spouse's PIA (62% of it with every delayed credit), while the other side is worth at least 70%, so the side holding a top-up loses either way.

Four simplifications, stated because they are user-visible:

- **Ranking.** The larger benefit is picked in today's dollars. That is the same ranking as in the month itself whenever every entry shares a COLA, which they do unless one sets `cola_override`. With different rates the sides can pass each other later and the survivor stays on the one picked, for a single entry as for several. The most that loses is the gap between the rates since the plan start: two sides equal today, half a point apart, differ by about 9% after 20 years and 14% after 30; a full point apart, about 18% and 25%.
- **No separate survivor claim.** A survivor who has their own benefit steps up no earlier than their own claiming month, or the first of them if they have several entries, reduced for that month. SSA lets the survivor benefit be taken separately as early as 60 (the "survivor benefit at 60, delay your own to 70" move), but an entry's claiming age is all a plan says about when they file.
- **No benefit of their own.** Such a survivor draws the widow(er)'s benefit from the death, or from 60 if younger. Benefits before 60 for a disability or a child in care are not modelled, since the plan records neither.
- **More than one survivor.** A household leaving more than one survivor is left alone entirely. A survivor benefit goes to a spouse, this model has no relationships in it, and handing it to each of two survivors is worse than not modelling it.

Not modelled at all: the $255 lump-sum death payment, and child's and mother's/father's benefits.

**Filing status.** `SurvivorTax` wraps two `BracketTax` and switches at `SimConfig::first_period_after(death)` — the period containing the death still files jointly, matching the IRS rule, and the next one does not. Only a joint filer has anything to lose, so a plan already filing Single gets no transition. The state schedule carries over unchanged: a plan holds one `StateTaxProfile`, the user's own figures, and inventing a survivor variant of them would be worse than leaving them alone. Since #218 a joint household's defaults are joint ones, so the survivor keeps joint brackets and a joint deduction while the federal side turns Single, and their state tax is understated. In Colorado, whose brackets are the same for every filer, that is the tax on a $16,600 larger deduction, about $700 a year in 2027 dollars; in California it is wider brackets too. Before #218 the defaults were single-filer figures for everyone, which overstated the couple's tax for the whole of their joint life instead. Switching state schedules at the first death would need a second profile on the plan. Qualifying surviving spouse status — joint rates and deduction for the two years after the death, for a survivor with a dependent child (IRC 2(a)) — is deliberately not modelled: no dependents appear in the plan, and a dependent child is rare in the decumulation years these plans are about. A survivor who would qualify is taxed as Single two years early, which overstates their tax. The age-65 additional deduction follows the IRS rule without a special case. A decedent counts on the joint return only if they were 65 at death, and deaths here fall on whole birthdays, so anyone who reached 65 in the year of death did so before dying.

The death year and the first Single year, with the expense step-down, the pension continuation, the stepped-up benefit, the deduction and the withdrawal gross-up all prorated or switched together, were computed on paper in #145 from Pub 501, Pub 915 and Rev. Proc. 2025-32. The engine matched them to the cent.

**Expenses.** `survivor_expense_factor` scales the expense streams *no single person owns*. Expenses owned by a person are left alone — they are that person's own cost, and their `end` boundary already says when they stop. The default is 1.0, no step-down: the convention clusters at 0.70–0.80, and the engine deliberately does not seed one, so the number is always one the user chose.

**Pensions.** `CashFlowStream::survivor_percentage` overrides `end` in both directions at the owner's death: the full amount stops there even if `end` ran later, and the fraction continues to plan end under the same growth rule. It starts at the death, or at the stream's own start if that is later (#235): nothing that had not begun is paid early. That holds for any stream carrying a share, spending as well as a pension. Federal law ties the annuity for a death before that date to the plan's earliest retirement age (29 USC 1055(e)), which a plan here does not record; the typed start is the closest thing to it, and the pension card says to enter the earlier date if the plan would pay a survivor sooner. A stream whose owner dies last is unaffected — there is no one for the continuation to run for. The UI's pension card is this same stream with `kind: Pension`: single life is an `AtDeath` end with no percentage, joint is `PlanEnd` plus a percentage (100% by default). The kind changes one thing in the engine — `growth` compounds from the pension's first payment (or the plan start, if it is already paying), and a survivor continuation keeps that anchor rather than restarting when it begins — because a pension statement quotes the check at commencement, not in plan-start dollars. `General` streams are untouched, so no saved plan projects differently.

### What a run returns (`sim/projection.rs`)

```rust
pub struct PeriodSnapshot {
    pub period: usize,
    pub period_start: YearMonth,
    pub balances: BTreeMap<AccountId, f64>,              // nominal, end of period
    pub income: f64,
    pub income_by_stream: BTreeMap<StreamId, f64>,       // sums to `income`
    pub expenses: f64,
    pub expenses_by_stream: BTreeMap<StreamId, f64>,     // sums to `expenses`
    pub taxes: f64,
    pub withdrawal_taxes: f64,                           // the gross-up's share of `taxes`
    pub early_withdrawal_penalty: f64,                   // the 10%'s share of `withdrawal_taxes`
    pub drawdown_phase: Option<String>,                  // the phase in force at period start
    pub contributions: f64,
    pub contributions_by_account: BTreeMap<AccountId, f64>, // sums to `contributions`
    pub employer_match: f64,                  // outside the cash identity
    pub one_time_contributions: f64,          // outside the cash identity, like the match
    pub required_distributions: f64,          // the forced share of `withdrawals`
    pub surplus: f64,
    pub withdrawals: BTreeMap<AccountId, f64>,
    pub growth: f64,                          // market growth and savings interest (#61)
    pub magi: f64,                            // ACA MAGI for the period (#186; see "Pre-Medicare healthcare is exogenous")
    pub net_worth: f64,
    pub deflator: f64,                        // price level at period start: divide flows by it
    pub deflator_end: f64,                    // at period end: divide balances and net worth by it
}

pub struct Projection {
    pub snapshots: Vec<PeriodSnapshot>,
    pub warnings: Vec<SimWarning>,   // DepletedFunds, ContributionClamped, …
    pub streams: Vec<StreamInfo>,    // every stream the run accrued, synthesized ones included
    pub one_time: Vec<OneTimeInfo>,  // each one-time deposit: account, entry, period, amount
}
```

`SimWarning` variants carry the numbers behind them (a clamp reports `period`, `requested` and `allowed`) because the UI renders warnings as text — `src/lib/warnings.ts` — rather than a count.

#### Attribution (#67)

The scalar totals are enough to show *how much* moved each year and nothing about *which* stream or account. The per-stream and per-account maps are decompositions of the scalars beside them — `tests/properties.rs` pins that each sums to its total — recorded in the one step that still knows the answer: `accrue_streams` is the only place a dollar of income knows its stream, and `contribute` the only place a contribution knows its account. Keys are the ids of the streams *as the engine ran them*, so a Social Security benefit or survivor continuation synthesized in `sim/survivor.rs` appears under its own id; `Projection::streams` lists every one with a readable name, which is what lets a view label them without mirroring the engine's id formats.

`withdrawal_taxes` is the one split of `taxes` the snapshot can honestly claim. The period's dollars meet the progressive schedule as a single stack (#54), and the drawdown reports what its gross-up *added* over the bill on base income; that addition is recorded, and nothing further is allocated. The engine never decides that "salary paid the tax", and the cash-flow composition diagram built on these fields is a hub for that reason — every inflow pools in the household and flows out from there. Employer match is deliberately outside the `income = outflow + surplus` identity, so it is not a flow in that diagram either.

`growth` records how much of each period's balance change was the market's (#61), which is what the Growth screen splits the plan into — money put in versus money the market added.

#### Growth above inflation (#258)

`growth` is nominal: every dollar earned, including the part that only keeps up with prices. The nominal view shows it as it is. The today's-dollars view shows **growth above inflation**, defined so that the parts add up in every year:

> opening balance + money put in + growth − withdrawals = net worth

Two price levels meet in that sum. Money that moves is divided by the period's start factor and net worth by its end factor (#146), and the opening balance is the last period's net worth at its own end factor, which is this period's start factor. Nominally, `net_worth - growth` is everything but growth: the opening balance with the year's money already moved, which is the money that was at work. So the sum leaves one value for growth:

> growth in today's dollars = `net_worth / deflator_end` − (`net_worth` − `growth`) / `deflator`

That is where the gap between the two factors goes. The engine moves a period's money at its start and gives it the whole period's return, so all of it first has to make up the period's inflation, and only what is left counts as growth. It follows that:

- Money earning exactly inflation shows zero, whatever goes in or out, and money earning less shows a negative figure.
- A partial first year needs nothing of its own: its factors are only its months apart, as its return is only its months' worth. The last period is a whole calendar year by construction.
- It is the same rate History's year table shows as the return after inflation, applied to the same money.
- Interest on savings is credited before the year's withdrawals and before leftover cash is swept in, so a savings account earning exactly inflation is off zero in a year it is drawn on or swept into, by the period's inflation on that money. That is the engine's order of steps, not a rounding.

`growthShown` in `lib/deflate.ts` is the one place it is computed. The Growth screen, the year inspector (and so History's), and the CSV's growth column all read it.

**Withdrawals in that sum are net of what went straight back.** A required distribution the household didn't need leaves a pre-tax account and is invested again in the same period. It was neither spent nor newly put in, so the Growth screen counts it as neither; counting it as put in would count the same dollar twice, and make a plan that spends less look worse. Tax paid on it did leave, and counts. The year inspector, Cash flow and the CSV show the gross withdrawal, because there it is money the household had in hand. The snapshot has no field for what went back, but everything else that moves a balance is recorded, so `growthData.ts` reads it as what the recorded figures leave unexplained of the change in net worth, up to the period's `required_distributions`.

**Leftover income the plan invests is money put in**, in both views: income above spending, swept in after `sweep_surplus_from`, that was never in an account. It is the rest of that same unexplained change. In a year with both, the distribution goes back first and only what is beyond it is new, which is the order `settle` reinvests them in.

`growthIdentity.test.ts` checks the sum in both views, over `fixtures/demo/growth-cases.json`: every demo scenario, and invented plans with partial years, early deaths, an HSA paid from withdrawals and accounts that run dry.

### Monte Carlo (`sim/monte_carlo.rs`)

A Monte Carlo run is `simulate` over `n_paths` values of `path_id`, in parallel with rayon. `StochasticReturns` holds no RNG state — the trait takes `&self` and paths run concurrently — so each call derives a fresh, reproducible seed from `(seed, path_id, period)`. Periods are independent draws; strategies share one market shock per `(period, path)` (see "Growth is one number per strategy"). `MonteCarloConfig { n_paths, seed }` has a `u32` seed so ts-rs emits a plain `number`: a `bigint` would not survive `JSON.stringify` over IPC.

`MonteCarloResult` carries the success rate (the fraction of paths that never depleted), per-period net-worth percentiles for the fan, and `MonteCarloDiagnostics`: when failed paths ran dry, and how failed and surviving paths compared on returns in the first five years of retirement and on withdrawal rate, anchored on the household's first full retirement year (#92). The "Why paths fail" card reads it. Every diagnostic is descriptive, not causal, and because draws are independent the model under-produces the clustered bad decade that sequence-of-returns risk is — so sequence-shaped failure is a floor here, not an estimate.

`RunControl` is the engine's whole interface to a run in flight: a progress counter of completed paths and a cancel flag, both plain atomics, so the engine stays free of IPC. The adapter samples the counter on a timer and sends it down a Tauri channel, and starting a run cancels the one before it.

The path count is a user setting in `settings.json` (Settings → Simulation): 5,000 by default, clamped to 100–100,000. Up to 10,000 paths the frontend re-runs after every edit; above that an edit marks the last result stale and the user runs on demand (#91). `run_monte_carlos` measures one or more plans at the **same config, seed included** — common random numbers, so the difference between two success rates is far less noisy than either rate's own margin. It is the only Monte Carlo command: the Plan screen sends a batch of one, and the Scenarios table and the What-if sandbox send several. A batch's plans run one after another, sharing one `RunControl`, so batch progress is one climbing number. The frontend's seed starts at 1 and is never persisted, so the same saved plan shows the same success rate on every launch; Re-roll draws a new one.


### Historical backtest (`sim/historical.rs`)

A backtest replays the plan against every start year in the bundled record (#178): cohort *Y* runs the whole plan with period *n* earning year *Y + n*'s returns under year *Y + n*'s inflation. It is `simulate` once per start year, in parallel with rayon, through the same loop as each Monte Carlo path; only the return model and the price level differ. Because the price level does, each start year is planned separately (see "Planning a run, then running paths"). `lib::run_with` builds each cohort's tax model and drawdown on that cohort's `PriceLevel::Path` (see "The price level"), so its brackets, limits, inflation-grown streams, Social Security, drawdown floors and deflators all follow its own history.

**The data** is `crates/engine/data/historical_us.csv`: one row per calendar year, January to January, of S&P Composite nominal total return, 10-year Treasury nominal total return, and CPI change, from Robert Shiller's `ie_data.xls`. `scripts/build-historical-data.mjs` derives it, reading the `.xls` itself, so regenerating it each year is one command. It checks the sheet's column headers first, so a layout change fails loudly rather than shifting a column. The file is about 5 KB, embedded with `include_str!` and parsed once. Shiller's prices are monthly averages, which smooths a year's return slightly: 2008 is −35.6% here against the −37% usually quoted.

**Tiers earn a fixed mix.** Each strategy earns `presets::strategy_stock_share` of the year's stock return and the rest of its bond return: 100/0 down to 20/80, the mixes the shipped defaults describe. The blend is taken afresh every year, so a replay rebalances annually by construction, and it carries that year's real stock–bond correlation for free. The plan's typed returns and volatilities are not read; they are the plan's forecast, and a replay needs none. A `FixedRate` account (and a Savings account's interest) keeps its typed nominal rate in every era, and taxable dividends keep the plan's `dividend_yield`; neither is in the data. Today's tax law applies in every era.

**Time.** Period 0 replays the start year. For a plan starting mid-year, that period is a stub and takes its share of the start year's return and inflation, as it would of any. In a deflation year, inflation-indexed figures fall with prices. That includes Social Security, since the statutory zero-COLA floor is not modelled.

**Recent start years.** History runs out before the horizon does for every start year within the plan's length of the present. Such a cohort is judged on the periods it covers: if it depleted inside them it is `Depleted` (a spent portfolio is not revived by the years we have not seen), and otherwise it is `InProgress`. The success rate is `succeeded / (succeeded + depleted)`, so a recent failure counts and a recent survivor, whose outcome is unknown, is left out and shown as a count. `simulate` still runs every cohort to the horizon, with the plan's own typed means and inflation past the data, and the result is cut back (`Projection::truncated`); none of those periods reach a summary or a ledger.

**What it returns.** `run_backtest` returns a `BacktestResult`: one `CohortSummary` per start year (status, the periods covered, the depletion period, net worth in plan-start dollars per period), the counts, the rate, and what each tier's mix compounded at after inflation over the whole record (`historical_real_return`, the figure the History screen holds against the plan's typed return). A cohort's figures are deflated by its own history, so two cohorts are both in today's dollars but not by the same road. `run_backtest_cohort` re-runs one start year for its ledger and returns a `CohortDetail`: the projection, cut to the covered periods, and a `MarketYear` per period (the historical year's stock, bond and CPI figures, and each strategy's blended return). Re-running is cheaper than shipping every cohort's projection over IPC.

**Speed.** A replay of every start year on the demo plans takes under 10 ms in a release build, and about the same in a development build: the workspace `Cargo.toml` compiles the engine optimized in development builds (`[profile.dev.package.engine]`, #283), so only the other crates run unoptimized. That speed is why there is no progress channel or cancel.

**It reads far kinder than Monte Carlo, and that is mostly the inputs.** On the seed plan, every complete window succeeds while Monte Carlo reports 54%; the demo's "retire at 55 on a bridge" scenario is 71% historically against 26%. Over the record, history compounds at 6.4% *real* for the 80/20 mix, while the shipped Aggressive default is 6.35% *nominal*, 3.25% real after 3% inflation: about three points a year less, by design, because the defaults are a forecast and not a replay. Volatility drag widens the gap further, since Monte Carlo's median path compounds below its typed mean, and so does mean reversion, which history has and i.i.d. draws do not. Neither number is wrong. They answer "has this plan survived the past?" and "does it survive the future I typed?", and a screen showing both has to say which is which.

---

## 5. Adapter (`src-tauri`)

### Files on disk

```
<data root>/                         ~/Documents/Retirement Planner by default;
│                                    Settings → Plan storage moves it
├── tax-figures.yaml (+ .bak)        the yearly tax figures every household uses
└── plans/
    ├── <household id>.yaml (+ .bak) one household: facts and every scenario (see "Storage and composition" for a renamed or copied file)
    ├── .history/<household id>/     a snapshot before the first edit of a session (one per household) and before every delete and restore, last 20 kept
    ├── .refreshes/<household id>/   the household as it stood before each refresh,
    │                                named for the month it left; never pruned
    ├── .trash/                      a household whose last scenario was deleted, a damaged file a snapshot replaced,
    │                                and a .bak whose household file is gone
    ├── .v1/                         version-1 plan files, moved aside by #109
    └── migration-<date>.txt         what the v1 → v2 migration kept and dropped
```

`settings.json` lives in the OS app-config directory: the plans-folder override, the active scenario's id and its household's, and the Monte Carlo path count. It is written to a temporary file and renamed into place, with a second copy of the same settings in `settings.json.bak` (the same ones, not the previous version, which could name a folder the plans have since left). No file at all is a new install; a file that can't be read falls back to the copy, and if that can't be read either, every command that needs the plans folder fails with a message saying so, which the app opens on (`LoadFailedScreen`, section 6), and nothing is written (#243). A plans folder that should be there and isn't fails every command the same way (`settings::existing_plans_dir`), so nothing recreates it, the tax-figures file included; it should be there once the user has chosen a folder or opened a plan, which is what tells it from a first launch (#242). `RETIREMENT_DATA_DIR` (`settings.rs`) relocates *all* of this under one root — settings under `<root>/config`, data at the root — and has to cover settings too, since `settings.json` is where a chosen plans location is recorded: redirecting only the plans folder would let the real settings point a demo run straight back at real data. `pnpm demo` sets it to a throwaway copy of `fixtures/demo/`.

"Change location…" (`migrate::change_storage_dir`) never writes to a file that already exists (#239). A folder with no plan files in `plans/` but some directly in it, or in `.history` or `.refreshes` directly in it, is refused with what to do about it, and nothing is written (#300): it is a backup as earlier versions exported it, or a `plans` folder picked itself. It goes by whether a file reads as a household or a version-1 plan, so other YAML doesn't count. One that can't be read, or is a household from a newer version, is refused too: taken for an empty folder, it would get a copy of the current plans. So is a backup holding `UNFINISHED BACKUP.txt` (see Export). The folder already in use, compared by resolved path, is a no-op. One that already has plans is opened as it is and nothing is copied, tax figures included, so the ones in that folder apply, or the built-in ones if it has none; if none of its plans can be read, it is refused, unless the folder in use opens no plan either, so there is nothing to stay with (#242). Only a folder without plans receives a copy of the household files, of each household's `.history` and `.refreshes` folders (matched by id, #244), and of the tax-figures file unless it has its own. A folder emptied of plans may still keep history under an arriving id; that belongs to another household, so it is renamed to `<id>.before-<timestamp>` rather than merged. `.trash` stays behind. The plan files are copied after everything else, so a copy cut short by the app being killed leaves a folder that still has no plans and is copied to afresh when chosen again. The setting is written last, and a copy that fails partway is undone, so the app stays with the old folder. Around the switch, `planStore.changeStorageDir` first settles any unsaved edit in the old folder, as every action that leaves the plan does (section 6); afterwards it empties the store and runs `init` again, because every command resolves the folder afresh. Legacy pre-#13 JSON plans in the old app-data folder are copied forward on first launch only, never into a folder the app has used (copy, never delete), and version-1 plan files become version-2 households (#109), with the originals moved to `.v1/`.

### Storage and composition (`storage.rs`)

Every plan command still takes and returns a `Plan`; `storage` composes one out of its household on the way out and decomposes it back on the way in. Files are keyed by the household's stable `id`, written atomically with a `.bak`, and `schema_version` is checked on load. A new id is never one that names a folder in `.history` or `.refreshes`, even with its household deleted or unreadable: the new household would list the old one's snapshots, and restoring one would replace it (#244).

Only one file per household is in use, because a file can be duplicated outside the app (#241): the one named `<id>.yaml`, which is the only name the app gives. If none is, the one written last is used, and among copies of the same moment the shortest name, so a household whose file was renamed still opens. Changes are written back to the file the household was read from, never to a second one, and so are its snapshots, pre-refresh copies and move to `.trash`. The other files are never written to; `list_ignored_files` returns them and the shell names them on screen, saying so when one was written later than the file in use and differs from it. A copy of the storage folder keeps each file's modification time, so the same file is in use at the other end. Saving also fills siblings in: a scenario with no policy for an entity the save has gets a copy of the saved scenario's, and one for an entity the save no longer has is pruned — so an account opened in one scenario exists in all of them, at the policy it was opened with, and `compose` never has to invent a retirement date. It then settles every scenario, the saved one included, against the accounts the file held before (see "When an account changes"). Duplicating a scenario copies its *policy*; the balances are shared, not duplicated. Saving a What-if is the same command given the scenario's plan with its changes: the copy takes its policy from that, household facts stay as on file, and it is written once, so a refused save leaves nothing behind (#248). A snapshot is the whole household file, so restoring one brings back the balances and every scenario together, and snapshots the current state first so the restore is itself undoable.

**A scenario is identified by its household's id and its own together (#302).** The app never gives out an id twice, but ids come from names, so the files of two computers in one folder can share scenario ids. The pair is unique among the files in use: only one file per household is, and within a file edited by hand to hold an id twice, the first scenario is the one meant. `opened::key` makes the pair one string, escaping a separator inside an id, and that key is the `id` of every `Plan` and `PlanSummary` the frontend gets and of every command it sends. It treats the key as opaque, so everything there that goes by a scenario's id (selection, caches, React keys, which figures are whose) goes by the pair. Keys stay out of every file: `commands.rs` adds them on the way out, `ScenarioRef` takes them apart on the way in, and folders in `.history` and `.refreshes` are named by the household's id as before. `settings.json` holds the two ids in two fields. One saved by an earlier version holds only the scenario's; if several households have it, the first opens, which is the one that version showed. Anywhere else, an id without a household is refused when more than one household holds it.

**A change is only written to the file the plan was opened from (#302).** The pair still doesn't say which file that was, since a sync service can put another in its place while the app is open. `opened::Session` remembers the file behind the open plan, its bytes, and who the household is (its people's ids and birth months, and whether it is the example, as in the version-1 migration). `storage::find_to_change`, which every change starts from, refuses when the household is now read from another file or the file is about other people, and says which files are involved. A file that was only renamed, with the same bytes, is followed. An edit made outside the app to a file that is still about the same people doesn't stop a save: as before, the open plan's facts replace the file's, but a snapshot of the file is taken first, even when the session already has one. `set_active_plan` is what makes the scenario last loaded the open one, so loading a sibling for a list or a comparison doesn't move it.

A file that can't be opened — damaged, empty, saved by a newer version, or with no scenario that composes — stays where it is and never stops the others from opening (#242). `list_unreadable_files` names each with its `problem` and the reason. Only `damaged`, a file that was read and makes no sense, can be restored; `newer_version` and `no_access` say nothing against the contents, which may be newer than any snapshot, so the screen says what to do instead and `restore_unreadable_file` refuses them too. Snapshots are found by file name, so a renamed file's are not found until it has its old name back, and one whose own `id:` line names another household is refused. When another file in use holds the same household, the screen says so and no restore is offered: the restored file would be used instead and the edits made to the other would drop out of sight. A restore copies the damaged file to `.trash`, moves its `.bak` there, which may be newer than the snapshot, and then replaces the file in one rename, so there is a plan file at every moment. When the file is the open plan's own, `planStore.restoreUnreadableFile` goes through `leavePlan` and reads the plan again; otherwise the next edit would save the old figures over the restored ones. The ids a damaged file mentions are never given out again.

A fresh install bootstraps nothing: `load_plan` returns `None` and the frontend shows the welcome screen, which either creates a plan from the household the user describes (`create_plan`) or writes the invented example (`create_sample_plan`, from `presets::seed_plan`, carrying `Plan::sample` so it stays labelled as an example) (#103).

### The refresh (`refresh.rs`)

`refresh_household(request: RefreshRequest) -> Plan` is one sitting: the balances the household has just re-read, the month they read them, and the start-dollar rates they re-affirmed (#111). It is the only writer that moves `as_of`. In order:

1. Refuse a month before the balances on file or after this one.
2. **Append** a dated `Observation` for each account whose reading actually differs, leaving the rest at their own older dates. No estimate is rolled forward, now or later.
3. Replace each benefit's statement figure.
4. **Pin** every `PlanStart` contribution entry to `Date(old as_of)` before the start moves, so a `StepUp` that had escalated to 12% does not re-resolve to the new start and fall back to 10%.
5. Move `as_of`, which every scenario composes its `sim_config.start` from.
6. Write the re-affirmed rates — a stream's amount, a flat contribution's, a one-time contribution's — into the active scenario and into each sibling the request names whose figure for the same target still matched.
7. Validate the composed plan, copy the outgoing household whole into `plans/.refreshes/<household id>/<the month it is leaving>.yaml`, and save.

The pre-refresh copies are deliberately unpruned, unlike `.history`: each is the projection the household was living with the last time they looked, recorded at the only moments that matter, and together they are the baseline a plan-versus-actual view would read. Nothing here grows a figure on its own: the screen shows the inflation-grown number beside each rate the move re-states and sends whichever one the user chose, so "keep" is the default and the honest act is typing the real one. A flat amount, and a pension not yet paying (its amount is its first payment), pays the same wherever the start is: the screen offers no growth for it, and does not name a sibling holding it that way when a grown figure is copied across (#279).

### Commands (`commands.rs`)

Every command is registered in `generate_handler!` in `src-tauri/src/lib.rs`. A command resolves paths, opens dialogs and calls one function; a rule that would otherwise need an `AppHandle` or `tauri::State` to run lives in a function over plain values, so a test can reach it (#194). Five are in that position: what `set_storage_dir` may copy is decided by `migrate::change_storage_dir(config_dir, old_base, new_base)`; `load_plan`'s launch sequence is `migrate::find_at_startup(base, legacy_plans, active, used_before)`; a new household's person ids come from `storage::person_ids`; the once-per-session pre-edit snapshot gate, one per household and shared by `save_plan` and `refresh_household`, is `SnapshotState::snapshot_before_change`; and the single Monte Carlo run slot is `MonteCarloState::{claim, release, cancel_if_current}`, whose run ids are what keep a stale Cancel from stopping the run that replaced its target. Tests build none of Tauri's runtime, because `plans_base_dir` reads `RETIREMENT_DATA_DIR`, a process-wide variable that parallel tests would race on. Grouped by what they serve:

- **Projection.** `run_projection(plan) -> Result<Projection, String>` is stateless: the frontend sends the whole plan (a few KB), the adapter validates it first and reads `tax-figures.yaml` on every call. `run_projections(plans) -> Vec<Result<Projection, String>>` does the same for several scenarios in one round-trip, one result each, so one invalid scenario does not blank the rest.
- **Monte Carlo.** `run_monte_carlos(plans, config, run_id, on_progress) -> Result<Option<Vec<Result<MonteCarloResult, String>>>, String>` is async and runs on a blocking thread so the window stays live; it clamps `n_paths`, `None` means cancelled, and one invalid plan gets its own `Err`. `cancel_monte_carlo(run_id)`, `get_monte_carlo_limits()` (the clamp range and the auto-run threshold), and `get_monte_carlo_paths()` / `set_monte_carlo_paths(paths)`.
- **Plans and scenarios.** Every scenario `id` here and below is a key (see "Storage and composition"). `load_plan() -> Option<Plan>` loads the active scenario, falling back to the first stored one, after running the one-shot migrations (legacy JSON only when the plans folder does not exist yet and the app was never used before, then version 1 → 2 keyed on the active id as it was *before* migrating, then cleanup); `load_plan_named(id)`, `save_plan(plan) -> AccountEffects` (what an account change did to which scenarios, by name), `settle_accounts(plan, before) -> SettledPlan` (the same for the open plan alone; reads and writes nothing), `list_plans() -> Vec<PlanSummary>` (with `household_id`, `household_name` and `sample`, so the switcher groups by household without loading anything), `list_ignored_files()` (household files not in use; see "Storage and composition"), `list_unreadable_files()` and `restore_unreadable_file(file, timestamp)` (files that can't be opened, same section), `create_plan(name, people)`, `create_sample_plan()`, `duplicate_plan(id, new_name, changes)` (`changes` only for a What-if), `delete_plan(id)` (the household is snapshotted first, every time, outside the once-per-session gate; the household file moves to `.trash` when its last scenario goes, never unlinked) and `set_active_plan(id)`.
- **Household.** `get_household(id)` — the facts behind a scenario, including each balance's as-of date, which the `Plan` does not carry (#110) — and `refresh_household(request)`. The store reads the household when a scenario opens and again after each save.
- **Snapshots.** `list_snapshots(id)` / `restore_snapshot(id, timestamp)`, for the household holding scenario `id`.
- **Tax figures.** `get_tax_figures()` returns the path, the figures in force, the built-in set and any load error; `save_tax_figures(figures)` validates and writes.
- **Historical backtest.** `run_backtest(plan) -> BacktestResult` replays every start year; `run_backtest_cohort(plan, start_year) -> CohortDetail` re-runs one for its ledger. Both validate the plan, read the tax figures in force, and run on a blocking thread, like Monte Carlo, but with no progress channel: a whole replay is a few percent of a default Monte Carlo run.
- **Presets and version.** `get_presets()` returns the default assumptions, the tax figures in force, the state tax presets and each strategy's stock share, so defaults live in one place (Rust) and the frontend never hardcodes a statutory figure. `engine_version()` is surfaced in the UI.
- **Quitting.** `watch_quit(on_quit)` hands over the channel that asks the frontend to quit, and `answer_quit(quit)` is its answer (`quit.rs`; section 6).
- **Storage.** `get_storage_info()`, `choose_storage_dir()` (a native folder picker), `set_storage_dir(path)` (opening the plans there, or copying the current ones if there are none; it returns which; with `get_storage_info`, one of the two commands that work while the folder is missing) and `reveal_storage_dir()`.
- **Export.** `export_plans()` writes a timestamped backup to a folder the user picks: a copy of `plans/` with `tax-figures.yaml` beside it, laid out as a storage folder, so choosing it under "Change location…" opens it and makes it the folder in use (#300). Until everything is in it, the backup is named `… (unfinished)` and holds `UNFINISHED BACKUP.txt`; a failed export removes it, the marker last, and only a folder that export created. `export_text_file(suggested_name, contents)` is the CSV export's write side; the formatting lives on the frontend, which knows the display basis. `export_report_pdf(suggested_name)` (macOS only, `pdf.rs`) drives WKWebView's print pipeline headlessly — `@media print` in `App.css` decides what is isolated, how it is coloured and how it paginates — because there is no cross-platform print-to-file API. Two things WebKit does shape those rules: it washes out grey text and drops backgrounds unless `print-color-adjust: exact` asks it not to (#270), and it ignores `break-inside` on the children of a flex column, so the report prints as blocks (#274). It also never repeats a table's column headings on later pages, even for a bare table. And it can print the document as though it were scrolled down, so that page 1 starts part way into the report and the end of the table is lost; which widths and plans do it is not predictable, so `html` is `overflow: hidden` in print (#337).
  `pdf_file.rs` handles the file (#305). The print engine writes a temporary file beside the chosen name, created before anything is printed, so a folder that can't be written to is reported at once; a locked or read-only file there is refused, since a move would replace it anyway. The print job reports nothing back, and with the disk nearly full it stops short while macOS calls it a success, so the file is moved to the chosen name only once it starts and ends as a whole PDF. A save that fails leaves an old PDF as it was and removes the temporary file.

---

## 6. Frontend (`src/`)

- **One store.** `store/planStore.ts` (Zustand) holds the active scenario's plan and projection, the scenario list for the switcher, Monte Carlo state and UI state. Inputs and results are separate, so a stale projection is detectable. Edits debounce (300 ms) into a re-projection and an autosave, and the previous projection stays on screen while the next computes. An edit that can move no number — the scenario's name, the dollar basis — is autosaved and nothing more: no projection, no Monte Carlo run, nothing marked stale. Only the active scenario is held in memory; switching, duplicating and deleting round-trip through the backend.
- **What the comparison table measures (#265).** Each row's figures cover that scenario's own whole plan and are labelled with its last year, apart from the net worth difference from the base. That is taken in a year both plans have, since a plan that runs longer would otherwise be compared across the extra years, and it is labelled with that year. Where both end in the same month it is their last year, so the difference is that of the end balances shown. Where they end at different times it is the last calendar year both cover in full: a plan's last year has income and spending only up to the last death while its balances run to December (see "Time conventions"), so comparing there would count the months only the longer plan goes on. A year counts as full when neither plan ends before the next January; the first one counts though it may begin mid-year, since every scenario compared starts in the household's as-of month. With no full year in common it is the last both reach, and the table says it is a part year. It is a dash when the base can't be projected. Someone living one year longer changes nothing until the shorter plan ends, so the difference can be about $0; the table says that the years after are not in it. The success rate and its difference are always about whole plans.
- **Figures belong to the open scenario, or there are none (#246).** Opening another scenario clears `projection` in the same update that changes `plan`; editing or replacing the same one keeps the previous projection until the next lands, and clears it if the next is refused. `projectionError` holds the reason a plan that loaded can't project; `error` is everything else, such as a refused save. The shell shows whichever way it went. A balance update or a snapshot restore that fails rejects instead, and the screen that asked says why beside what was pressed (#281). `Dashboard`'s `NEEDS_PROJECTION` says which destinations are made of figures (Plan, Cash flow, Growth, History, What-if), and `NoProjection` stands in for those; Inputs, Update balances, Scenarios and Settings always work, with the reason in a banner above them. A screen that keeps results of its own (`lib/backtest.ts`, the What-if draft) remembers which scenario they are about.
- **A kept answer goes by what it was worked out from (#247, #250).** A plan is compared by `resultInputs` (`lib/planResults.ts`): everything in it but the scenario's name and `display_real_dollars`, so a new field counts until someone leaves it out there. The store, What-if and the Comparison go by that, not by the plan object, which is replaced on every edit: it decides whether there is anything to project and whether an answer on its way still applies. History follows the projection object. Saving is the other way round and goes by the object, since every edit has to reach the file. Two changes show in no plan, so each has a counter in the store. New tax figures change no plan: `taxFiguresRevision` goes up, every kept Monte Carlo answer is found by a key that includes it, the Comparison's projections and the What-if draft are worked out again, and a Plan run started before the change is dropped if it still finishes. So is a projection begun before it that was still waiting on a save: `taxFiguresChanged` projects that plan itself. A household file can also be rewritten beyond the plan on screen, by a restore, a balance refresh, or a save that changed what the scenarios share (`householdFacts` in `planStore.ts`): `householdRevision` goes up, and the Comparison and the Scenarios screen's change summaries read the other scenarios again. The Comparison finds Monte Carlo answers by the plan's contents, not its id, which a new scenario can take from a deleted one. The two counters are separate because the second says nothing about the open plan, whose run is usually in flight when its own balance is saved. History needs neither: it replays on each new projection. An edit to `tax-figures.yaml` made outside the app moves no counter.
- **Three ways to have nothing open, or nothing to show.** No plans at all is the welcome screen, with a way to Settings for plans kept elsewhere; plans that couldn't be read set `loadFailure`, which is `LoadFailedScreen`, with the reason, Try again and Settings; a plan that can't project is the shell, as above. `loadFailure` covers a missing folder (`missingFolder`) and a folder where no file can be read (`files`, listed with their snapshots) (#242). When some files can be read the shell opens as usual and `UnreadableFilesNotice` names the rest.
- **No edit is dropped without asking (#245).** `saveState` says whether the open plan's edits are on disk: `saved`, `waiting` (the debounce), `saving` or `failed`. Anything but `saved` is unsaved, and `waiting` and `saving` mean a save is on its way. Whatever leaves or replaces the open plan — switching, duplicating, saving a What-if, updating balances, restoring a snapshot, creating a plan, changing folder, deleting the open scenario — goes through `leavePlan`, one action at a time; one that waited its turn is refused if it was about the scenario open when it was asked for and another has opened since. It saves the edits first and, if that is refused, sets `unsavedPrompt`, which `UnsavedEditsDialog` shows: stay, or discard them. With nothing unsaved it goes straight on. Deleting a scenario that isn't open leaves the open plan and its edits alone. Until the next plan opens, no timer saves, because a late save would undo a refresh or a restore; an edit made in that window is saved to the scenario it was made in (switching, branching), made again on the new version (refresh, restore), or, when neither is possible, reported. A projection and its save are judged apart, so a refused save doesn't hold back a projection that worked.
- **An account change is settled before it is projected (#202, #227).** The accounts screen changes only the account. When the open plan's accounts have changed, the store calls `settle_accounts` before projecting and saving, so the plan on screen is the one that is written. It compares first with the plan as it last settled it (`lastSettled`), then, if a save hasn't gone through since, with the plan as last saved (`stored`). The first is what lets an account be changed and changed back while saves fail: against the saved plan alone nothing would differ, and the settings would keep following the first change. The second is what the save itself will do, since it compares with the file, so the save finds nothing left to do in the open scenario and is there for the siblings. An edit that lands while the engine is answering is settled in its turn, and an unsettled plan is never sent to be saved. `accountEffects` collects what was changed, and `AccountEffectsNotice` lists it with the scenarios' names until it is dismissed. Scenarios listed as needing something removed come off the list after a save or a deletion, once they project again. A dropdown whose stored value isn't among its options shows it as an extra option (`SelectField`), never as another choice.
- **Quitting saves first (#249).** Every way out of the app waits for the frontend, which owns the unsaved edits: `src-tauri/src/quit.rs` asks through the channel `watch_quit` registered, the store's `quit` action goes through `leavePlan`, and `answer_quit` says to go ahead. There are two ways out on macOS and each is held back separately: closing the window is Tauri's `CloseRequested`, while Cmd+Q, the Dock, logging out and shutting down are AppKit's `terminate:`, which Tauri can't hold back, so `quit.rs` adds `applicationShouldTerminate:` to `tao`'s app delegate. It answers "later", so a logout waits for the save and then carries on. Edits that can't be saved bring up the same question as any other action, replacing one already open, and that calls a logout off. Nothing can keep the app from quitting: before the frontend has loaded nothing is asked, and one that doesn't answer has five seconds, counted on a thread of its own.
- **A save that is stuck is reported.** `save_plan`, `delete_plan` and `restore_unreadable_file` run off the main thread, so a disk that stops answering can't freeze the window or Cmd+Q; `HouseholdWrites` keeps them from interleaving, and the store sends saves one at a time, in order. After three seconds the shell says so, and a quit asks what to do. Other actions keep waiting for it, and for a scenario being deleted or a damaged file being restored beside the open plan, because one that landed after a refresh or a restore would undo it.
- **Monte Carlo runs beside the deterministic projection**, never awaited with it, on the path count and auto-run threshold the backend reports. The chart's Monte Carlo band toggle is session-only.
- **One road to the run slot.** The backend runs one Monte Carlo at a time, and starting a run cancels the one before it. `lib/monteCarloRunner.ts` is the only caller of those commands: it hands out run ids from one counter, passes on progress only from the run that is current, and reports how each run ended — finished with one outcome per plan, cancelled, or replaced. It knows nothing of the store. The store owns the Plan screen's Monte Carlo fields and one runner, and decides what a finished run means, such as dropping a result whose plan's `resultInputs`, or whose tax figures, changed meanwhile. `store/useMonteCarloBatch.ts` serves the Scenarios and What-if screens: a screen passes key and plan pairs and gets back answers, progress, whether Run is needed, and Run and Cancel, while path count, seed and limits come from the store. It runs only what has no answer yet, and the Plan screen's own answer counts as one (#269), so the first What-if move runs the draft alone and the Comparison runs only the other scenarios. Every kept answer is found by one key, `answerKey` in `lib/planResults.ts`: the plan's `resultInputs`, the seed, the path count and `taxFiguresRevision`. The store records it beside its result as that lands (`monteCarloKey`), because the result stays on screen after any of the four has moved on, and `monteCarloStale` marks it only when no run is coming to replace it. The batch applies the auto-run threshold to the paths left to run, remembers 12 answers (a failure counts as one, so it is not retried) and never drops one currently asked for. The Plan screen's run always goes first: a batch waits for it, gives way if one starts, and retries when the slot frees.
- **Pure view-models.** Chart components draw from `*Data.ts` builders in `components/charts/` — plain functions from a `Projection` to chart rows, tested with vitest — so the charting library is not load-bearing. What composes them is covered by one smoke suite (`components/layout/screens.smoke.test.tsx`): every screen, Inputs once for each of its sections, is rendered in four states — the demo household with Monte Carlo finished, a household `create_plan` just made (people and nothing else), a run in flight, and a plan that can't project, which goes through the shell because that is what decides what stands in for the figures — and must not throw and must show its landmark. The data is `fixtures/demo/screens/*.json`, written by `demo_fixtures.rs` from the engine's own output and checked there, so it cannot drift from the shape the engine returns the way a hand-built projection does. It pins the shape and every number in it, so regenerating it writes any new numbers too and its diff has to be read before committing; `golden-projections.csv` pins the demo's projections separately.
- **The rail is labelled, and collapses to icons.** `Rail.tsx` holds the destinations in two named groups (`NAV_GROUPS`, Plan and Setup) with Report and Settings below them; collapsing is the same component with the labels dropped, not a second one. Which destination is current is `Dashboard`'s `destination` state — there is no router. Whether the rail is collapsed is a per-user display preference kept in the webview's `localStorage` (`lib/railPreference.ts`), not in `settings.json`: it is read synchronously, so the first paint is already the right width, where a value fetched over IPC would arrive after the rail had rendered at the default. It holds no financial data, so it sits outside the `RETIREMENT_DATA_DIR` root on purpose.
- **Real dollars are a division.** The today's-dollars toggle divides each flow by its snapshot's `deflator` and each balance or net worth by its `deflator_end` client-side (`lib/deflate.ts`); no engine round-trip. Growth is the one figure that is a difference of two such divisions (see "Growth above inflation").
- **Warnings are text.** `src/lib/warnings.ts` renders each `SimWarning` from the numbers it carries.
- **The History screen** (`HistoryScreen`, `CohortLedger`, `charts/backtestData.ts`) holds its own data rather than the store's: `lib/backtest.ts` runs `run_backtest` while the screen is mounted, keyed on the projection's identity, so it replays once per settled edit rather than per keystroke and drops a response a newer request has overtaken. A start year's ledger re-runs `run_backtest_cohort` on selection and reuses the Plan screen's chart, balances and inspector over that cohort's projection, whose own deflators make the today's-dollars toggle follow its history. The overview's figures are always today's dollars, since the engine returns them that way. A card beside the headline sets the historical and Monte Carlo rates side by side with `historical_real_return` against the plan's typed real return for its largest strategy, because the two rates routinely differ by tens of points.
- **The What-if sandbox** (`lib/whatIf.ts`, `WhatIfScreen`) is a pure function from the saved plan and a set of knobs — whole-year retirement shifts, a spending scale, return, volatility and inflation shifts, longevity — to a hypothetical `Plan`. The inflation shift moves Social Security's cost-of-living rates by the same amount, the plan's and any benefit's own, since that increase follows prices; a fixed increase on any other stream stays (#232). It has no IPC and no persistence, because its one invariant is that a hypothetical never reaches disk; the only path to a file is `promoteToScenario`, which the user asks for by name, and which is offered only once the knobs have settled and the engine has projected the draft they make. Both sides run at the same seed and path count, so the difference is the change and not the draw.

  The knobs outlive the screen (#306), in `store/whatIfStore.ts`: a store of its own, apart from the plan store and importing no command, so nothing in it can be saved, and quitting forgets it. It holds the open scenario's knobs, the typed name, the Monte Carlo switch and whether a save is under way; no answer, so the draft and its runs are worked out again on return. It empties when the plan store's scenario id changes, which it watches itself because the screen may not be there; the id names the household too, and a change of folder closes the plan first. A plan edited meanwhile keeps the knobs and says so, and `fitOverrides` drops the shift of a person who has gone and pulls a knob back inside its new limit. That is done when the screen next shows figures, not on each edit, so a plan half-way through being edited loses nothing.
- **What a scenario changes** (`lib/scenarioDiff.ts`, `ScenarioChanges`) is a pure function over two composed plans of one household, shown as a line under each name on the Scenarios screen that opens into the full list (#191). Every scenario is compared with the household's first — first in its file (`PlanSummary.first`), not by name, though the list is by name — so there is one reference and nothing to choose, and a branch of a branch lists what it inherited too. Since the two plans share every fact, the diff can only find policy; still, each type a plan is made of has a table, typed over its keys, that marks every field a fact, not policy, or a labelled setting, and each list entry's legend destructures every field it describes — so a field added in Rust is a `tsc` error here until it is described, the way `decompose` refuses a field with no side. List entries match by id, so removing one reads as a removal rather than every later entry changing. Lump sums are matched across accounts, so one that moved reads as a move. No line may read the same on both sides: a rate shows as many decimals as it holds, amounts go to the cent only when whole dollars would match, accounts that share a name are told apart, and `scenarioDiff.test.ts` edits every value in a plan one at a time to hold the tables to it (#268).
- **The report** (`ReportView`) is the Plan screen assembled once for printing or filing, exported to PDF through `export_report_pdf`. The CSV export is built on the frontend and written through `export_text_file`.
- **Staleness.** `lib/staleness.ts` tones the balances' as-of cue: plain under three months, a warning from three, a nudge to refresh from six (#110).
- **Generated types only.** Every engine type the frontend touches comes from `src/types/generated/`.

---

## 7. Extending the engine

### What slots in

- **A new trait impl.** The historical-sequence `ReturnModel` this predicted landed as `HistoricalReturns` with no trait change. It is built per start year instead of reading the start year from `path_id`, because each cohort needs its own price level too, and a blended per-strategy series carries that year's real cross-asset correlation for free. The ordered `DrawdownStrategy` this predicted — `PhasedDrawdown` — did land as another impl behind the trait, which gained one defaulted method (`phase`) so a snapshot can name the phase in force. A second kind of phase, the MAGI target (#187), landed inside that impl with no trait change: one more field on `WithdrawalResult` carries its overrun out to `settle`.
- **A new step.** A behavior that moves money because the calendar says so — as RMDs do — is a function over `PeriodState` in `sim/period.rs`, placed in the pipeline where its money has to be. If it reads no balance, return or tax bill it is a planning step in `sim/planning.rs` instead, and costs Monte Carlo nothing per path. One that feeds the period's income runs before `settle`, so it is inside the single tax pass.
- **A new field.** Schema changes go through the `*Wire` deserializers (`AccountWire`, `AssumptionsWire`, `PersonWire`) with `#[serde(default)]`, so a file written before the field loads as exactly what it meant and projects identically. That pattern is well established, and none of the extensions below needs a breaking schema change. `src-tauri/src/released_files.rs` opens the demo file of each release since v0.6, as that release committed it, and pins what it projects to (#282); it catches only a default those files happen to exercise, so a new one still needs a test of its own. Each new fact or choice has two possible homes since #109: a figure read off a statement — a loan balance, a property value — goes on the household with a dated observation, and a choice or an assumption — an appreciation rate, a sale year — goes on the scenario. An observation on the scenario side, or a scenario variable on the household, is the mistake to look for in review.
- **Tests for tax law.** The golden-file and property tests pin engine *mechanics*; they say nothing about whether a threshold is right. Anything that models a rule of tax law lands with hand-computed micro-cases in the style of `strategies/tax.rs`'s test module, where the arithmetic is checkable by reading.

### Where the current design pushes back

Four places where the engine currently gets to assume something for free, and a new feature would take that away.

1. **`net_worth` is the sum of account balances** (`FinishedPeriod::net_worth`, `sim/period.rs`). Liabilities — a mortgage, a student loan — would redefine that figure for every existing plan, and it feeds the headline tiles, the comparison table's net-worth and delta columns, the Monte Carlo fan and every golden file. The change would be correct, but it is not additive the way a new field is: under the saved-output rule in `CLAUDE.md` it has to be announced and measured, not shipped as a quietly smaller number. Debt should be a container parallel to `Account`, never a negative balance in the account array, and amortization a step.
2. **Every drawdown can reach every account it is given.** `ProportionalDrawdown` sells from all of them in proportion to balance; `PhasedDrawdown` draws a stack first but falls back to everything the stack leaves out, and even a floor is released rather than held (`strategies/`). That is deliberate — a household with money left has not failed — but it means any new asset container is a liquidity question first: a house modelled as an account would be sold a slice at a time to cover a bad year, and counted as spendable in every depletion test and every success rate, overstating the one number people act on. An illiquid asset needs a container that contributes to net worth and to nothing the drawdown can reach. A **hard** floor is the same question in miniature, and the answer here was to make floors soft.
3. **The withdrawal gross-up assumes tax is continuous.** `solve` (`strategies/drawdown.rs`) runs the fixed-point iteration `gross = net_needed + marginal(gross)` up to 100 times, and since #187 falls back to bisection on `gross − marginal(gross) = net_needed` when the iteration has not settled. The bisection needs only that the net rises with the gross, which holds for every rule modelled today — the early-withdrawal penalty is linear in the draw, no marginal rate reaches 100%, and a MAGI target's pinned band, where the fixed point *can* oscillate, lowers the cost as the gross rises. Every plan that converged before still converges in the loop, so its answer did not move. A cliff — IRMAA, where one dollar of income can add about $1,000 a year of premium, or an ACA subsidy — is still unmodelled, and it would make the net jump *down* at the threshold: the equation can then have no solution, when the extra dollar drawn to pay a surcharge is what triggers it. The bisection now has a defined answer for that, the smallest gross it finds whose net covers the need, but that answer sits just past the cliff, and whether it is the right one to report is a modelling question, not a numerical one. This is the same shape of failure as #54, and it applies to any income-tested rule, including a phase-out or a state credit. Settle it before the first cliff lands: compute the cliff outside the gross-up as a step, accepting a bounded, explainable understatement in the year a household crosses a tier, or accept the bracketed answer and say in the snapshot that a year sits on a cliff.
4. **`TaxResult` has no structure.** It is `{ tax: f64 }` (`strategies/tax.rs`); nothing can ask a `TaxModel` for a marginal rate or where the next threshold sits, which is the question a Roth conversion or any bracket-filling withdrawal is built on. The least invasive answer is a trait method with a default implementation that locates the next threshold by searching over `tax()` — correct for every impl, including ones not yet written — rather than widening `TaxResult`, which would force `FlatTax` to invent thresholds it does not have.
