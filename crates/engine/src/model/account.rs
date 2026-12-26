use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{legacy, GrowthRule, PersonId, StreamBoundary};

/// The IRA and elective-deferral limits `migrated_plan_type` sorts a pre-#32
/// account's typed limit between. Frozen here rather than read from the
/// user's tax figures: which bucket an old file lands in must not depend on
/// what year's figures are loaded when it happens to be opened.
const IRA_CONTRIBUTION_LIMIT: f64 = 7_500.0;
const ELECTIVE_DEFERRAL_LIMIT: f64 = 24_500.0;

pub type AccountId = String;

#[derive(Serialize, Deserialize, TS, Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[ts(export)]
pub enum AccountKind {
    /// Brokerage: contributions form cost basis; withdrawals realize gains
    /// proportionally, taxed as capital gains.
    Taxable,
    /// 401(k)/Traditional IRA: withdrawals are ordinary income.
    TraditionalPreTax,
    /// Roth IRA/401(k): qualified withdrawals are untaxed. Before 59½ only
    /// contributions (`Account::cost_basis`) are; earnings are ordinary
    /// income, and penalized — see `sim::early_access`.
    Roth,
    /// Cash savings: no cost basis, unlike `Taxable` — a savings account has
    /// no unrealized gain to realize. Its interest is taxed as ordinary
    /// income in the period it accrues (see `sim::period::accrue_interest`),
    /// not deferred to withdrawal, so withdrawals themselves are untaxed:
    /// every dollar in the account has already been taxed, either as the
    /// salary it was contributed from or as the interest it earned.
    Savings,
    /// Health Savings Account: pre-tax in like `TraditionalPreTax`, untaxed
    /// out like `Roth` — the one combination neither existing variant
    /// covers. Assumes withdrawals are qualified medical spending, the
    /// standard simplification; this app does not model the ordinary-income
    /// treatment (plus penalty pre-65) of a non-qualified withdrawal.
    Hsa,
}

/// Which statutory contribution bucket an account draws on.
///
/// Deliberately orthogonal to `AccountKind`, which is the *tax treatment*
/// axis: a Roth 401(k) and a Roth IRA are taxed identically and capped
/// separately, while a traditional IRA and a Roth IRA are taxed differently
/// and share one cap. Two axes, each with one job — folding a statutory
/// bucket distinction into `AccountKind` instead would force every `match`
/// in the tax and drawdown paths to grow for a distinction those paths do
/// not care about.
///
/// 457(b) has a statutorily separate limit from 401(k)/403(b), so it is a
/// variant here rather than folded into `EmployerPlan`; HSA, SEP-IRA, and
/// SIMPLE IRA each carry their own statutorily distinct limit for the same
/// reason.
#[derive(Serialize, Deserialize, TS, Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[ts(export)]
pub enum PlanType {
    /// 401(k)/403(b)/401(a)/TSP elective deferrals, sharing one limit per
    /// person. 401(a) plans vary by employer and are not always subject to
    /// this cap in reality — approximated here rather than modeled exactly.
    EmployerPlan,
    /// Traditional and Roth IRAs, sharing one (much smaller) limit.
    Ira,
    /// 457(b) governmental deferred-compensation plans: statutorily separate
    /// from `EmployerPlan`, so a person can max out both in the same year.
    Plan457b,
    /// Health Savings Account under **self-only** HDHP coverage: its own
    /// per-person limit, plus the age-55 catch-up. Every HSA saved before
    /// family coverage existed is this, which is what keeps it projecting
    /// as it did.
    Hsa,
    /// Health Savings Account under **family** HDHP coverage. The family
    /// limit belongs to the household, not to each person: every
    /// family-coverage HSA in the plan shares one, while each owner's
    /// age-55 catch-up stays their own (IRC 223(b)(5)). The one bucket not
    /// keyed by person — see `sim::contributions`.
    HsaFamily,
    /// SEP-IRA: employer-only contributions, capped at the much higher
    /// 415(c) annual-additions figure. No employee catch-up.
    SepIra,
    /// SIMPLE IRA: its own elective-deferral limit, separate from a regular
    /// IRA, with its own SECURE 2.0 catch-up tiers.
    SimpleIra,
    /// No statutory cap — a taxable brokerage or a savings account.
    None,
}

impl PlanType {
    /// The bucket an account of this kind belongs to by default. Follows the
    /// convention the kind labels already imply: pre-tax means a
    /// 401(k)-style plan, Roth means a Roth IRA. Overridable per account.
    pub fn default_for(kind: AccountKind) -> Self {
        match kind {
            AccountKind::Taxable | AccountKind::Savings => PlanType::None,
            AccountKind::TraditionalPreTax => PlanType::EmployerPlan,
            AccountKind::Roth => PlanType::Ira,
            AccountKind::Hsa => PlanType::Hsa,
        }
    }
}

/// A percent-of-salary escalation: the "up a point a year to 15%" a 401(k)
/// plan document calls auto-escalation.
///
/// Lives inside `PercentOfSalary` rather than beside it, so escalating a
/// flat amount or a federal maximum — neither of which is a percentage —
/// cannot be written down. `FederalMaximum` needs no equivalent: the
/// statutory table already indexes and steps up at 50 and 60.
#[derive(Serialize, Deserialize, TS, Clone, Copy, Debug, PartialEq)]
#[ts(export)]
pub struct StepUp {
    /// Added to `percent` each whole year after the entry's resolved start
    /// (0.01 = one point a year). Years count from the *entry's* start, not
    /// the plan's: an entry opening in 2029 at 5% steps from 2029.
    #[serde(with = "crate::model::number::or_nan")]
    #[ts(as = "f64")]
    pub points_per_year: f64,
    /// Where it stops (0.15 = 15%). Validation requires it to be at or
    /// above `percent` — a cap below the starting percentage would be a
    /// silent no-op, and stepping *down* is not modelled.
    #[serde(with = "crate::model::number::or_nan")]
    #[ts(as = "f64")]
    pub cap: f64,
}

/// How much goes into an account over an entry's active window.
///
/// A tagged enum rather than a number plus flags, so the combinations that
/// do not mean anything cannot be written down — the same approach
/// `StreamBoundary` and `GrowthRule` take. Struct variants rather than
/// tuple variants so that fields a mode later grows (an escalation, a growth
/// rule) live *inside* the variant they belong to and invalid combinations
/// stay unrepresentable.
#[derive(Serialize, Deserialize, TS, Clone, Copy, Debug, PartialEq)]
#[ts(export)]
pub enum ContributionRule {
    /// Fraction of the owner's gross salary for the period (0.08 = 8%),
    /// resolved against their income streams. Grows with the salary, so it
    /// holds its real value without any indexing machinery — and it is the
    /// basis an employer match is expressed against.
    PercentOfSalary {
        #[serde(with = "crate::model::number::or_nan")]
        #[ts(as = "f64")]
        percent: f64,
        /// Auto-escalation, if the plan has one: `percent` rises by
        /// `points_per_year` each whole year until it reaches `cap`. `None`
        /// — the default, and what a plan written before this field existed
        /// loads as — is a percentage that stays put.
        #[serde(default)]
        step_up: Option<StepUp>,
    },
    /// A flat annual amount. **Nominal by default** (`GrowthRule::None`): it
    /// does not index with inflation, so it buys less every year. That is
    /// correct for an account funded by a fixed standing transfer, and the
    /// UI says so rather than letting it decay silently.
    ///
    /// `growth` is the escape hatch for the transfer the owner actually
    /// raises each year. It follows the **stream convention**: `amount` is
    /// then in simulation-start dollars and is grown from *plan* start, not
    /// from the entry's own start — so `Inflation` holds the entry's real
    /// value at what the amount buys today, whenever the entry begins.
    FlatAmount {
        #[serde(with = "crate::model::number::or_nan")]
        #[ts(as = "f64")]
        amount: f64,
        #[serde(default)]
        growth: GrowthRule,
    },
    /// The statutory maximum for the account's `plan_type`, indexed forward
    /// and stepped up for the owner's catch-up tier. Stored as intent rather
    /// than a number so the plan stays correct as limits index and the owner
    /// ages — see `TaxFigures::annual_limit`.
    FederalMaximum,
}

impl Default for ContributionRule {
    fn default() -> Self {
        ContributionRule::FlatAmount {
            amount: 0.0,
            growth: GrowthRule::None,
        }
    }
}

pub type ContributionId = String;

/// One dated contribution to an account: a rule and the window it applies
/// over, in the same `StreamBoundary` vocabulary a cash-flow stream uses.
///
/// An account carries a **list** of these, so "$200/month now and $1,200
/// from January", "open this account in three years and fund it until I
/// retire", or a contribution that legitimately outlives the owner's
/// retirement (a spousal IRA, an HSA under HDHP coverage) are all just
/// entries. Entries on one account sum; the statutory clamp still applies
/// per account and per person — see `sim::contributions`.
///
/// Entries have an id (a React key, distinct within the account) and an
/// optional name. The UI describes an entry from its data either way, and
/// shows a name beside that description rather than instead of it — so a
/// name only ever says what the entry is *for*, and moving its dates cannot
/// make the name wrong.
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[ts(export)]
pub struct Contribution {
    pub id: ContributionId,
    /// "Auto-invest", "Bonus sweep". Empty when unnamed, which is the
    /// default and what an entry written before names existed loads as.
    #[serde(default)]
    pub name: String,
    pub rule: ContributionRule,
    /// First month the entry contributes. `PlanStart` is the usual choice.
    pub start: StreamBoundary,
    /// Exclusive. `AtRetirement(owner)` reproduces what every account did
    /// before entries were dated: contribute while the owner still works.
    pub end: StreamBoundary,
}

impl Contribution {
    /// The entry every plan written before dated contributions had: `rule`
    /// from plan start until `owner` retires. What the migration below
    /// produces, and the shape a new account starts with.
    pub fn until_retirement(
        id: impl Into<ContributionId>,
        rule: ContributionRule,
        owner: &PersonId,
    ) -> Self {
        Contribution {
            id: id.into(),
            name: String::new(),
            rule,
            start: StreamBoundary::PlanStart,
            end: StreamBoundary::AtRetirement(owner.clone()),
        }
    }
}

/// A lump sum that arrives from outside the plan — the proceeds of a home
/// sale, an inheritance — and lands in one account in one month.
///
/// Not a `Contribution` with a one-month window, and the difference is the
/// point. A contribution is paid out of household cash: `settle` subtracts it
/// from the period's income, and a year whose income cannot cover it sells
/// investments to make up the difference, so a house sale entered that way
/// would fund itself out of the portfolio instead of adding to it. These
/// dollars never pass through household cash, exactly like the employer
/// match: they raise one balance and touch nothing else — not income, not
/// tax, not `contributions`, not surplus. See `sim::planning::deposit_one_time`.
///
/// Only a brokerage (`Taxable`) or `Savings` account can receive one.
/// Every other account caps what can go in each year, and a lump sum held to
/// that cap would silently lose the rest, so validation refuses the
/// combination rather than modelling a rollover.
///
/// Scenario policy, not a household fact: selling the house is a choice one
/// branch makes and another does not, so it lives in `AccountPolicy` beside
/// the recurring entries.
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[ts(export)]
pub struct OneTimeContribution {
    /// Distinct within the account, across `contributions` and
    /// `one_time_contributions` both: the editor and the Refresh screen find
    /// an entry by its account and id.
    pub id: ContributionId,
    /// What the money is — "House sale". The only description a lump sum
    /// has: a recurring entry explains itself by its rule and window, and
    /// "$350,000 in April 2042" does not say why.
    pub name: String,
    /// What lands, net of everything the plan does not model — a mortgage
    /// payoff, selling costs, tax on the gain. With `GrowthRule::Inflation`
    /// it is in simulation-start dollars ("what we'd net if we sold today");
    /// with `GrowthRule::None` it is the exact nominal figure.
    #[serde(with = "crate::model::number::or_nan")]
    #[ts(as = "f64")]
    pub amount: f64,
    /// Grown from *plan* start to the start of the period it lands in — the
    /// convention `CashFlowStream::annual_amount` and `FlatAmount::growth`
    /// follow — so an `Inflation` amount deflates back to exactly the figure
    /// typed.
    pub growth: GrowthRule,
    /// The month it lands: a specific month, or a person-relative boundary
    /// so "when we retire" moves with the retirement date. Validation refuses
    /// `PlanStart`, which a refresh moves forward past money the refreshed
    /// balances already hold, so it would land twice; and `PlanEnd`, the
    /// exclusive horizon, where nothing ever lands.
    pub date: StreamBoundary,
}

/// The pre-dated-contributions `ContributionRule`: tuple-shaped, so it
/// serialized as `!PercentOfSalary 0.1`. Read only by `AccountWire` to
/// migrate an older plan file; nothing writes it.
#[derive(Deserialize, Clone, Copy)]
enum LegacyContributionRule {
    PercentOfSalary(f64),
    FlatAmount(f64),
    FederalMaximum,
}

impl From<LegacyContributionRule> for ContributionRule {
    fn from(legacy: LegacyContributionRule) -> Self {
        match legacy {
            LegacyContributionRule::PercentOfSalary(percent) => ContributionRule::PercentOfSalary {
                percent,
                step_up: None,
            },
            LegacyContributionRule::FlatAmount(amount) => ContributionRule::FlatAmount {
                amount,
                growth: GrowthRule::None,
            },
            LegacyContributionRule::FederalMaximum => ContributionRule::FederalMaximum,
        }
    }
}

/// One tier of an employer match formula.
///
/// Real plan documents are tiered — "100% of the first 3% of salary, then
/// 50% of the next 2%" — which is `[{3%, 100%}, {2%, 50%}]`. A single flat
/// percentage is the one-tier case, so the ergonomic default costs nothing
/// and the shape still fits the plans people actually have.
#[derive(Serialize, Deserialize, TS, Clone, Copy, Debug, PartialEq)]
#[ts(export)]
pub struct MatchTier {
    /// How wide this tier is, as a fraction of salary (0.03 = "the first
    /// 3%"). Tiers apply in order, each consuming the employee's deferral
    /// percentage until it runs out.
    #[serde(with = "crate::model::number::or_nan")]
    #[ts(as = "f64")]
    pub employee_percent: f64,
    /// What fraction of the employee's deferral in this tier the employer
    /// adds (1.0 = "100% of", 0.5 = "50% of").
    #[serde(with = "crate::model::number::or_nan")]
    #[ts(as = "f64")]
    pub match_percent: f64,
}

/// Tax treatment of matched dollars.
///
/// Traditionally the match lands pre-tax even when the employee defers Roth;
/// post-SECURE 2.0 a Roth match is permitted, so this is a choice rather than
/// an assumption. It selects *which account receives the money*, not just a
/// label: an account's `kind` is what the drawdown and tax paths read, so
/// pre-tax dollars sitting in a Roth account would be withdrawn untaxed. See
/// `sim::contributions::match_target`, and `EmployerMatch::deposit_into` for
/// naming the receiving account outright.
#[derive(Serialize, Deserialize, TS, Clone, Copy, Debug, PartialEq, Eq)]
#[ts(export)]
pub enum MatchDestination {
    PreTax,
    Roth,
}

/// The employer's side of an employer plan: what it puts in, and how.
///
/// Two parts, because plan documents have two. `nonelective_percent` is
/// paid on salary alone; `tiers` are paid only against what the employee
/// defers. A plan may have either, or both, and they sum.
///
/// The type name is **historical**. It held only a match until #160, and it
/// is the `employer_match` key on every saved plan, the `PeriodSnapshot`
/// field and a CSV column — renaming it would buy a nicer word at the cost
/// of a migration across all four.
///
/// Declared **per account**, not per person: the formula belongs to an
/// employer's plan document, and an account is what stands for a plan here.
/// Someone with two jobs has two plans with two different formulas, which
/// a per-person field could not express.
///
/// Vesting is **deliberately deferred**, not forgotten. An unvested balance
/// that never vests is a real planning consideration for someone changing
/// jobs, and modelling it needs a schedule plus a leaving date — neither of
/// which exists yet. Until then every employer dollar is treated as vested.
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[ts(export)]
pub struct EmployerMatch {
    /// What the employer adds regardless of the employee's own deferral, as
    /// a fraction of salary (0.10 = "10% of pay, match or no match").
    ///
    /// A safe-harbor non-elective or profit-sharing contribution: the
    /// employer's share of a plan whose document does not ask the employee
    /// to defer anything to earn it. It is paid whenever there is salary,
    /// so it stands alone — `tiers` may be empty — and it stacks on the
    /// tiers when a plan has both.
    ///
    /// `#[serde(default)]` so a plan saved before #160 loads at 0.0 and
    /// projects identically, the `social_security` precedent. The default
    /// is field-local, so no `Wire` shape is needed for it.
    #[serde(default, with = "crate::model::number::or_nan")]
    #[ts(as = "f64")]
    pub nonelective_percent: f64,
    /// Applied in order. Empty means the employer matches nothing — which
    /// is a complete plan when `nonelective_percent` is set.
    pub tiers: Vec<MatchTier>,
    pub destination: MatchDestination,
    /// The account the employer's money is paid into, when the user has
    /// named one (#175). Its `kind` has to be the one `destination` names —
    /// validation holds the two together — so naming an account never
    /// changes the tax treatment, only which balance grows.
    ///
    /// `None` is the rule every plan used before this field existed: the
    /// declaring account when its kind already agrees, otherwise the owner's
    /// first employer-plan account of that kind in plan order. It stays the
    /// default because it is right for the ordinary single-account plan, and
    /// because resolving it the old way is what keeps a saved plan
    /// projecting as it did. Naming an account matters when the employer
    /// pays into a contract of its own (TIAA's employer and employee
    /// contracts are separate accounts of the same kind), or when a Roth
    /// deferral's pre-tax match would otherwise land in whichever pre-tax
    /// plan happens to be listed first — an old employer's 401(k), say.
    ///
    /// `#[serde(default)]`, field-local like `nonelective_percent`.
    #[serde(default)]
    pub deposit_into: Option<AccountId>,
}

/// How an account is invested: one of the named strategies the plan
/// prices in `Assumptions::strategy_returns`, or a fixed rate the account
/// grows at on its own.
///
/// The type name and the `allocation` field name are unchanged from the
/// asset-class era (#129) deliberately. The named variants serialize
/// identically, so a household file's `allocation: Aggressive` needs no
/// migration at all, `decompose`'s routing of the field to the household is
/// untouched, and the rationale on `HouseholdAccount::allocation` — an
/// allocation is how the money is invested *today*, a fact and not a policy
/// — stays true word for word.
#[derive(Serialize, TS, Clone, Copy, Debug, PartialEq)]
#[ts(export)]
pub enum AllocationRef {
    VeryAggressive,
    Aggressive,
    Moderate,
    Conservative,
    VeryConservative,
    /// A fixed nominal annual rate (0.045 = 4.5%) applied directly to the
    /// balance each period, bypassing `Assumptions::strategy_returns`
    /// entirely — a savings or money-market rate, a CD ladder, or a
    /// hand-blended portfolio the named strategies don't describe. Like
    /// `ContributionRule::FlatAmount`, this is nominal by design: it does
    /// not track inflation on its own.
    ///
    /// This is the pre-#129 `Cash(f64)` generalized. That variant was legal
    /// only on a `Savings` account and was the only thing `accrue_interest`
    /// would accept; a fixed rate is now legal on any kind, and the
    /// annual-taxable-interest treatment derives from `AccountKind::Savings`
    /// alone.
    FixedRate(f64),
}

/// Deserialization shape for `AllocationRef`, carrying the two variants
/// plans written before #129 used. A wire enum rather than
/// `#[serde(from = ...)]` only because ts-rs cannot parse that container
/// attribute and warns on every build — the same rationale as `Plan`'s,
/// `Account`'s and `Assumptions`'s hand-written `Deserialize`.
///
/// The migration lives on the type rather than on `AccountWire`, so
/// `Account`, `HouseholdAccount` and any future holder of the field all
/// migrate with no change of their own.
#[derive(Deserialize)]
enum AllocationRefWire {
    VeryAggressive,
    Aggressive,
    Moderate,
    Conservative,
    VeryConservative,
    FixedRate(#[serde(with = "crate::model::number::or_nan")] f64),
    /// Pre-#129, when the variant was called `Cash` and only a `Savings`
    /// account could carry one. Same number, same meaning.
    Cash(#[serde(with = "crate::model::number::or_nan")] f64),
    /// Pre-#129 hand-written asset-class weights. Migrated to the fixed rate
    /// they blended to rather than snapped to a named strategy, so a
    /// hand-edited allocation is never silently replaced by a preset nobody
    /// chose. See `legacy::blend_custom` for which return table it blends
    /// against, and why.
    Custom(legacy::ClassRates),
}

impl<'de> Deserialize<'de> for AllocationRef {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Ok(match AllocationRefWire::deserialize(deserializer)? {
            AllocationRefWire::VeryAggressive => AllocationRef::VeryAggressive,
            AllocationRefWire::Aggressive => AllocationRef::Aggressive,
            AllocationRefWire::Moderate => AllocationRef::Moderate,
            AllocationRefWire::Conservative => AllocationRef::Conservative,
            AllocationRefWire::VeryConservative => AllocationRef::VeryConservative,
            AllocationRefWire::FixedRate(rate) | AllocationRefWire::Cash(rate) => {
                AllocationRef::FixedRate(rate)
            }
            AllocationRefWire::Custom(weights) => {
                AllocationRef::FixedRate(legacy::blend_custom(&weights))
            }
        })
    }
}

#[derive(Serialize, TS, Clone, Debug)]
#[ts(export)]
pub struct Account {
    pub id: AccountId,
    pub owner: PersonId,
    pub kind: AccountKind,
    pub name: String,
    /// Starting balance in nominal dollars as of the simulation start.
    pub balance: f64,
    /// After-tax dollars in the starting balance. On a `Taxable` account,
    /// its cost basis: withdrawals split into principal and gains by it. On
    /// a `Roth`, contributions to date: before 59½ they come back free of
    /// tax and penalty, and the rest is earnings (see `sim::early_access`).
    /// `None` reads as zero — for a Roth, that the whole balance is
    /// earnings, the conservative reading of a figure nobody entered.
    pub cost_basis: Option<f64>,
    pub allocation: AllocationRef,
    /// Which statutory limit this account is held to. The cap is shared per
    /// person per year with the owner's other accounts in the same bucket
    /// rather than granted per account — see `sim::contributions`.
    pub plan_type: PlanType,
    /// What goes into this account and when: dated entries that sum. Empty
    /// means nothing is contributed. Every entry is the owner's own money,
    /// paid out of household cash; the employer's share is `employer_match`,
    /// and money from outside the plan is `one_time_contributions`.
    pub contributions: Vec<Contribution>,
    /// Lump sums from outside the plan that land in this account — a home
    /// sale, an inheritance. Unlike `contributions` they are not paid out of
    /// household cash; see `OneTimeContribution`. Validation allows them
    /// only on a `Taxable` or `Savings` account.
    pub one_time_contributions: Vec<OneTimeContribution>,
    /// What the employer puts into this plan, if anything: a percent of
    /// salary it adds outright, a tiered match on the employee's own
    /// deferrals, or both. Either way these are employer dollars: they do
    /// not count against the employee elective-deferral limit, only against
    /// the much higher 415(c) annual-additions cap.
    pub employer_match: Option<EmployerMatch>,
    /// Elects the Rule of 55: withdrawals from this employer plan after the
    /// owner separates from service in or after the year they turn 55 carry
    /// no 10% additional tax. Opt-in, because not every plan allows it and
    /// not every household relies on it; checked against the owner's dates
    /// at simulate time, and reported as `SimWarning::Rule55Ineligible`
    /// when it does not hold.
    pub rule_of_55: bool,
}

/// Deserialization shape for `Account`, carrying the fields plans written
/// before contribution modes (#32) and before dated contributions (#78)
/// had, so both still load.
///
/// A wire struct rather than `#[serde(default)]` on the new fields because
/// none of the defaults can be computed field-locally: `contributions` has
/// to read the legacy single `contribution` (or, older still,
/// `annual_contribution`) plus the account's own id and owner, and
/// `plan_type` has to read `kind`. Same migration intent as the
/// `#[serde(default)]` precedent documented on `sweep_surplus_from` and
/// `social_security`.
///
/// The legacy per-account `contribution_limit` no longer survives as a
/// field — the engine owns statutory limits now, indexed and with catch-up
/// tiers, instead of reading a frozen user-typed number. It is still read
/// once, to pick the bucket: see `migrated_plan_type`.
#[derive(Deserialize)]
struct AccountWire {
    id: AccountId,
    owner: PersonId,
    kind: AccountKind,
    name: String,
    #[serde(with = "crate::model::number::or_nan")]
    balance: f64,
    #[serde(default)]
    cost_basis: Option<f64>,
    allocation: AllocationRef,
    #[serde(default)]
    plan_type: Option<PlanType>,
    /// The dated list. Wins whenever present, even if the older keys are
    /// also there.
    #[serde(default)]
    contributions: Option<Vec<Contribution>>,
    /// #32–#77: one undated rule, applied from plan start until the owner
    /// retired. Becomes a one-entry list with exactly those boundaries.
    #[serde(default)]
    contribution: Option<LegacyContributionRule>,
    /// Plans written before one-time contributions existed load with none.
    #[serde(default)]
    one_time_contributions: Vec<OneTimeContribution>,
    /// `#[serde(default)]` so plans saved before #33 load with no match,
    /// unchanged — the same precedent as `social_security`.
    #[serde(default)]
    employer_match: Option<EmployerMatch>,
    /// Plans written before the election existed make none.
    #[serde(default)]
    rule_of_55: bool,
    /// Pre-#32: a flat nominal figure applied unchanged every period.
    #[serde(default)]
    annual_contribution: Option<f64>,
    /// Pre-#32: a user-typed statutory cap. Read only by
    /// `migrated_plan_type`.
    #[serde(default)]
    contribution_limit: Option<f64>,
}

/// The bucket a pre-#32 account belonged to, recovered from the limit it
/// carried.
///
/// `AccountKind` alone puts every pre-tax account in the employer-plan
/// bucket, which is wrong for a traditional IRA — and the old schema *did*
/// record enough to tell, in the limit the user typed. This is #31's
/// `bucket_for` heuristic, kept for exactly one job: reading a plan file
/// written before the field existed. It is strictly better than ignoring
/// the limit, and it never runs at simulate time, where the field is now
/// read directly.
///
/// A taxable account is `None` regardless of any stale limit — validation
/// requires the two axes to agree there.
fn migrated_plan_type(kind: AccountKind, contribution_limit: Option<f64>) -> PlanType {
    let default = PlanType::default_for(kind);
    let Some(limit) = contribution_limit else {
        return default;
    };
    if default == PlanType::None {
        return default;
    }
    if (limit - IRA_CONTRIBUTION_LIMIT).abs() <= (limit - ELECTIVE_DEFERRAL_LIMIT).abs() {
        PlanType::Ira
    } else {
        PlanType::EmployerPlan
    }
}

/// Hand-written rather than `#[serde(from = "AccountWire")]` only because
/// ts-rs cannot parse that container attribute and warns on every build; the
/// behavior is identical.
impl<'de> Deserialize<'de> for Account {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        AccountWire::deserialize(deserializer).map(Account::from)
    }
}

impl From<AccountWire> for Account {
    fn from(w: AccountWire) -> Self {
        let contributions = w.contributions.unwrap_or_else(|| {
            let rule = w
                .contribution
                .map(ContributionRule::from)
                .unwrap_or_else(|| ContributionRule::FlatAmount {
                    amount: w.annual_contribution.unwrap_or(0.0),
                    growth: GrowthRule::None,
                });
            vec![Contribution::until_retirement(
                format!("{}-contribution", w.id),
                rule,
                &w.owner,
            )]
        });
        Account {
            plan_type: w
                .plan_type
                .unwrap_or_else(|| migrated_plan_type(w.kind, w.contribution_limit)),
            contributions,
            one_time_contributions: w.one_time_contributions,
            employer_match: w.employer_match,
            rule_of_55: w.rule_of_55,
            id: w.id,
            owner: w.owner,
            kind: w.kind,
            name: w.name,
            balance: w.balance,
            cost_basis: w.cost_basis,
            allocation: w.allocation,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A plan file written before #32 carries `annual_contribution` and
    /// `contribution_limit` and neither new field.
    #[test]
    fn legacy_account_migrates_to_a_flat_amount() {
        let json = r#"{
            "id": "401k",
            "owner": "p1",
            "kind": "TraditionalPreTax",
            "name": "401k",
            "balance": 100000.0,
            "cost_basis": null,
            "allocation": "Aggressive",
            "annual_contribution": 23000.0,
            "contribution_limit": 23000.0
        }"#;
        let account: Account = serde_json::from_str(json).expect("legacy account parses");
        assert_eq!(
            account.contributions,
            vec![Contribution::until_retirement(
                "401k-contribution",
                ContributionRule::FlatAmount {
                    amount: 23_000.0,
                    growth: GrowthRule::None,
                },
                &"p1".to_string(),
            )]
        );
        assert_eq!(account.plan_type, PlanType::EmployerPlan);
        assert_eq!(account.employer_match, None, "no match until one is set");
    }

    /// A match written before #160 has no `nonelective_percent` key. It
    /// loads at zero, so the account's employer contribution is the tiers
    /// alone and the plan projects exactly as it did.
    #[test]
    fn a_match_without_a_non_elective_percent_loads_at_zero() {
        let yaml = "
tiers:
- employee_percent: 0.03
  match_percent: 1.0
destination: PreTax
";
        let employer: EmployerMatch = serde_yaml_ng::from_str(yaml).expect("pre-#160 match parses");
        assert_eq!(employer.nonelective_percent, 0.0);
        assert_eq!(employer.tiers.len(), 1);
        assert_eq!(employer.deposit_into, None, "pre-#175: routed by kind");
    }

    /// A plan file written between #32 and #78 carries one tuple-shaped
    /// `contribution` rule. It becomes the one entry that reproduces what
    /// it did: from plan start until the owner retires.
    #[test]
    fn a_single_undated_rule_migrates_to_a_one_entry_list() {
        let yaml = "
id: alex-401k
owner: alex
kind: TraditionalPreTax
name: Alex 401(k)
balance: 340000.0
cost_basis: null
allocation: Aggressive
plan_type: EmployerPlan
contribution: !PercentOfSalary 0.1
employer_match: null
";
        let account: Account = serde_yaml_ng::from_str(yaml).expect("undated account parses");
        assert_eq!(
            account.contributions,
            vec![Contribution {
                id: "alex-401k-contribution".to_string(),
                name: String::new(),
                rule: ContributionRule::PercentOfSalary {
                    percent: 0.1,
                    step_up: None,
                },
                start: StreamBoundary::PlanStart,
                end: StreamBoundary::AtRetirement("alex".to_string()),
            }]
        );

        // The unit variant, in the same undated shape.
        let account: Account = serde_yaml_ng::from_str(&yaml.replace(
            "contribution: !PercentOfSalary 0.1",
            "contribution: FederalMaximum",
        ))
        .expect("undated account parses");
        assert_eq!(
            account.contributions[0].rule,
            ContributionRule::FederalMaximum
        );
    }

    /// A plan written by #78 — a dated list, but no `step_up` and no
    /// `growth` — loads as exactly the rules it meant: a percentage that
    /// stays put and a flat amount that stays nominal. Both fields are
    /// `#[serde(default)]`, so escalation is purely additive.
    #[test]
    fn an_account_written_before_escalation_loads_unescalated() {
        let yaml = "
id: alex-401k
owner: alex
kind: TraditionalPreTax
name: Alex 401(k)
balance: 340000.0
cost_basis: null
allocation: Aggressive
plan_type: EmployerPlan
contributions:
- id: alex-401k-contribution
  rule: !PercentOfSalary
    percent: 0.1
  start: PlanStart
  end: !AtRetirement alex
- id: alex-401k-extra
  rule: !FlatAmount
    amount: 1200.0
  start: PlanStart
  end: !AtRetirement alex
employer_match: null
";
        let account: Account =
            serde_yaml_ng::from_str(yaml).expect("pre-escalation account parses");
        assert_eq!(
            account.contributions[0].rule,
            ContributionRule::PercentOfSalary {
                percent: 0.1,
                step_up: None,
            }
        );
        assert_eq!(
            account.contributions[1].rule,
            ContributionRule::FlatAmount {
                amount: 1_200.0,
                growth: GrowthRule::None,
            }
        );
    }

    /// An account written before one-time contributions and contribution
    /// names loads with neither: no lump sums, and every entry unnamed.
    #[test]
    fn an_account_written_before_one_time_contributions_loads_with_none() {
        let yaml = "
id: joint-brokerage
owner: alex
kind: Taxable
name: Joint brokerage
balance: 120000.0
cost_basis: 88000.0
allocation: Aggressive
plan_type: None
contributions:
- id: joint-brokerage-contribution
  rule: !FlatAmount
    amount: 6000.0
    growth: None
  start: PlanStart
  end: !AtRetirement alex
employer_match: null
";
        let account: Account = serde_yaml_ng::from_str(yaml).expect("account parses");
        assert!(account.one_time_contributions.is_empty());
        assert_eq!(account.contributions[0].name, "");
        assert!(!account.rule_of_55);
    }

    /// The dated list wins over any older key left beside it.
    #[test]
    fn the_dated_list_wins_over_legacy_keys() {
        let json = r#"{
            "id": "a",
            "owner": "p1",
            "kind": "Taxable",
            "name": "a",
            "balance": 0.0,
            "allocation": "Moderate",
            "plan_type": "None",
            "contributions": [],
            "contribution": {"FlatAmount": 5000.0},
            "annual_contribution": 7000.0
        }"#;
        let account: Account = serde_json::from_str(json).expect("account parses");
        assert!(account.contributions.is_empty());
    }

    /// The old schema could not name the bucket, but the limit the user
    /// typed says which one it was — a traditional IRA is `TraditionalPreTax`
    /// like a 401(k), and only its $7,500-ish limit tells them apart.
    #[test]
    fn a_legacy_ira_limit_migrates_into_the_ira_bucket() {
        let account = |kind, limit: f64| {
            let json = format!(
                r#"{{"id":"a","owner":"p1","kind":"{kind}","name":"a","balance":0.0,
                    "cost_basis":null,"allocation":"Moderate","annual_contribution":0.0,
                    "contribution_limit":{limit}}}"#
            );
            serde_json::from_str::<Account>(&json).expect("legacy account parses")
        };
        assert_eq!(
            account("TraditionalPreTax", IRA_CONTRIBUTION_LIMIT).plan_type,
            PlanType::Ira,
        );
        assert_eq!(
            account("TraditionalPreTax", ELECTIVE_DEFERRAL_LIMIT).plan_type,
            PlanType::EmployerPlan,
        );
        // A Roth 401(k) is the mirror case: `Roth` alone would say IRA.
        assert_eq!(
            account("Roth", ELECTIVE_DEFERRAL_LIMIT).plan_type,
            PlanType::EmployerPlan,
        );
    }

    #[test]
    fn legacy_plan_type_defaults_follow_the_account_kind() {
        // An uncapped account carries no signal, so the kind decides. A
        // taxable account stays `None` even if a stale limit says otherwise.
        for (kind, expected) in [
            (AccountKind::Taxable, PlanType::None),
            (AccountKind::TraditionalPreTax, PlanType::EmployerPlan),
            (AccountKind::Roth, PlanType::Ira),
            (AccountKind::Savings, PlanType::None),
            (AccountKind::Hsa, PlanType::Hsa),
        ] {
            assert_eq!(PlanType::default_for(kind), expected);
            assert_eq!(migrated_plan_type(kind, None), expected);
        }
        assert_eq!(
            migrated_plan_type(AccountKind::Taxable, Some(IRA_CONTRIBUTION_LIMIT)),
            PlanType::None,
        );
    }

    /// Round-tripping a current account leaves the dated list alone,
    /// boundaries included.
    #[test]
    fn current_account_round_trips() {
        let account = Account {
            id: "a".into(),
            owner: "p1".into(),
            kind: AccountKind::Roth,
            name: "Roth IRA".into(),
            balance: 1.0,
            cost_basis: None,
            allocation: AllocationRef::Moderate,
            plan_type: PlanType::Ira,
            contributions: vec![Contribution {
                id: "a-contribution".into(),
                name: "Roth from 2029".into(),
                rule: ContributionRule::PercentOfSalary {
                    percent: 0.08,
                    step_up: None,
                },
                start: StreamBoundary::Date(super::super::YearMonth::new(2029, 1)),
                end: StreamBoundary::PlanEnd,
            }],
            one_time_contributions: vec![],
            employer_match: None,
            rule_of_55: false,
        };
        let json = serde_json::to_string(&account).unwrap();
        let back: Account = serde_json::from_str(&json).unwrap();
        assert_eq!(back.contributions, account.contributions);
        assert_eq!(back.plan_type, PlanType::Ira);
    }

    /// A one-time contribution round-trips whole: name, amount, growth rule
    /// and a person-relative date.
    #[test]
    fn a_one_time_contribution_round_trips() {
        let account = Account {
            id: "brokerage".into(),
            owner: "p1".into(),
            kind: AccountKind::Taxable,
            name: "Joint brokerage".into(),
            balance: 1.0,
            cost_basis: Some(1.0),
            allocation: AllocationRef::Moderate,
            plan_type: PlanType::None,
            contributions: vec![],
            one_time_contributions: vec![OneTimeContribution {
                id: "house-sale".into(),
                name: "House sale".into(),
                amount: 350_000.0,
                growth: GrowthRule::Inflation,
                date: StreamBoundary::AtRetirement("p1".into()),
            }],
            employer_match: None,
            rule_of_55: false,
        };
        let yaml = serde_yaml_ng::to_string(&account).unwrap();
        let back: Account = serde_yaml_ng::from_str(&yaml).unwrap();
        assert_eq!(back.one_time_contributions, account.one_time_contributions);
    }
}
