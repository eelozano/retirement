use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{
    Account, AccountKind, AllocationRef, ContributionRule, DrawdownPhase, DrawdownPolicy,
    EmployerMatch, GrowthRule, MatchDestination, PhaseRule, PhaseStart, Plan, PlanType,
    StackSource, StreamBoundary, StreamDirection, StreamKind, YearMonth,
};

/// Bounds on any date in a plan. `YearMonth::new` asserts the month range,
/// but serde deserialization constructs the struct field-by-field and never
/// calls it — so a hand-edited plan file (or any future UI path) can carry a
/// nonsense date. An out-of-range month silently normalizes through
/// `month_index()` (month 85 reads as the next year), and an absurd year
/// makes `simulate()` allocate a period per year between plan start and end,
/// so a stray digit turns into hundreds of thousands of snapshots.
const MIN_YEAR: i32 = 1900;
const MAX_YEAR: i32 = 2200;

/// Upper bound on an age a boundary can be pinned to. Deliberately past any
/// life expectancy: a window that opens after everyone has died contributes
/// nothing, which is a plan worth simulating, while an age of 300 is a typo.
const MAX_AGE: u8 = 120;

/// A single reason a plan cannot be simulated or saved. `field` is a
/// stable, dotted path (e.g. `"accounts[1].owner"`) the frontend can use to
/// highlight the offending input; `message` is shown to the user as-is.
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[ts(export)]
pub struct ValidationError {
    pub field: String,
    pub message: String,
}

impl Plan {
    /// Structural and range checks a `Plan` must pass before it is simulated
    /// or persisted. Deliberately narrow: only conditions that would crash,
    /// produce nonsensical output, or corrupt storage — not financial-planning
    /// advice (e.g. an unaffordable spending rate is a `DepletedFunds`
    /// warning from `simulate()`, not a validation error).
    pub fn validate(&self) -> Vec<ValidationError> {
        validate(self)
    }
}

fn validate(plan: &Plan) -> Vec<ValidationError> {
    let mut errors = Vec::new();

    check_date(
        &mut errors,
        "sim_config.start",
        "The plan start date",
        plan.sim_config.start,
    );
    validate_people(plan, &mut errors);
    check_someone_is_alive(plan, &mut errors);
    validate_accounts(plan, &mut errors);
    validate_streams(plan, &mut errors);
    validate_social_security(plan, &mut errors);
    validate_assumptions(plan, &mut errors);
    if let DrawdownPolicy::Phased(phases) = &plan.assumptions.drawdown {
        validate_phases(plan, phases, &mut errors);
    }
    // Last, so a figure already refused in its own words isn't reported twice.
    check_numbers(plan, &mut errors);

    errors
}

fn err(field: &str, message: &str) -> ValidationError {
    ValidationError {
        field: field.to_string(),
        message: message.to_string(),
    }
}

/// Every number that isn't one: `.nan` or `.inf` in a hand-edited file, or a
/// value left empty there (see `model::number`). A range check can't see
/// these — every comparison with NaN is false — and one of them turns net
/// worth into NaN.
///
/// Found by walking the plan as it would be written out, so a new field is
/// covered without being listed here.
fn check_numbers(plan: &Plan, errors: &mut Vec<ValidationError>) {
    // A YAML value, unlike a JSON one, can hold NaN and infinity.
    let tree = match serde_yaml_ng::to_value(plan) {
        Ok(tree) => tree,
        Err(e) => {
            errors.push(err("", &format!("This plan couldn't be checked: {e}")));
            return;
        }
    };
    let mut paths = Vec::new();
    unusable_numbers(&tree, &mut String::new(), &mut paths);
    for path in paths {
        let said = errors.iter().any(|e| {
            path.strip_prefix(e.field.as_str())
                .is_some_and(|rest| rest.is_empty() || rest.starts_with(['.', '[']))
        });
        if !said {
            let (whose, figure) = owner_of(plan, &path);
            errors.push(err(
                &path,
                &format!(
                    "{whose}: \"{figure}\" isn't a usable number. Enter it again, or correct it \
                     in the plan file."
                ),
            ));
        }
    }
}

/// Collects the dotted path of each NaN or infinity under `value`, spelled as
/// `ValidationError::field` spells them.
fn unusable_numbers(value: &serde_yaml_ng::Value, path: &mut String, found: &mut Vec<String>) {
    use serde_yaml_ng::Value;
    let parent = path.len();
    match value {
        Value::Number(n) if n.as_f64().is_some_and(|f| !f.is_finite()) => {
            found.push(path.clone());
        }
        Value::Sequence(items) => {
            for (i, item) in items.iter().enumerate() {
                path.push_str(&format!("[{i}]"));
                unusable_numbers(item, path, found);
                path.truncate(parent);
            }
        }
        Value::Mapping(map) => {
            for (key, item) in map {
                if parent > 0 {
                    path.push('.');
                }
                path.push_str(key.as_str().unwrap_or_default());
                unusable_numbers(item, path, found);
                path.truncate(parent);
            }
        }
        // An enum's variant: not part of the path, as in `contributions[0].rule`.
        Value::Tagged(tagged) => unusable_numbers(&tagged.value, path, found),
        _ => {}
    }
}

/// Who a number at `path` belongs to, as the screen names them, and the rest
/// of the path, which is what to look for in the plan file.
fn owner_of<'a>(plan: &Plan, path: &'a str) -> (String, &'a str) {
    let entry = |list: &str| -> Option<(usize, &'a str)> {
        let (index, figure) = path
            .strip_prefix(list)?
            .strip_prefix('[')?
            .split_once("].")?;
        Some((index.parse().ok()?, figure))
    };
    if let Some((i, figure)) = entry("accounts") {
        return (format!("\"{}\"", plan.accounts[i].name), figure);
    }
    if let Some((i, figure)) = entry("streams") {
        return (format!("\"{}\"", plan.streams[i].name), figure);
    }
    if let Some((i, figure)) = entry("social_security") {
        let name = plan
            .person(&plan.social_security[i].owner)
            .map_or("Someone", |p| p.name.as_str());
        return (format!("{name}'s Social Security"), figure);
    }
    match path.strip_prefix("assumptions.") {
        Some(figure) => ("The assumptions".to_string(), figure),
        None => ("The plan".to_string(), path),
    }
}

/// Month in 1..=12 and year within [MIN_YEAR, MAX_YEAR]. `label` names the
/// date the way the user sees it, e.g. "Alex's birth date".
fn check_date(errors: &mut Vec<ValidationError>, field: &str, label: &str, date: YearMonth) {
    if !(1..=12).contains(&date.month) {
        errors.push(ValidationError {
            field: field.to_string(),
            message: format!("{label} has an invalid month ({}).", date.month),
        });
    }
    if !(MIN_YEAR..=MAX_YEAR).contains(&date.year) {
        errors.push(ValidationError {
            field: field.to_string(),
            message: format!(
                "{label} must be between {MIN_YEAR} and {MAX_YEAR} (got {}).",
                date.year
            ),
        });
    }
}

/// Everything that can be wrong with one dated field: a month or year nobody
/// could mean, or an event of a person who isn't in the plan — which resolves
/// to no month at all, so the engine drops the entry, or never sweeps.
///
/// `what` names the field in the messages, and `date` names it where the
/// calendar month itself is at fault.
fn check_when(
    errors: &mut Vec<ValidationError>,
    plan: &Plan,
    field: &str,
    what: &str,
    date: &str,
    when: &StreamBoundary,
) {
    let (person, event) = match when {
        StreamBoundary::PlanStart | StreamBoundary::PlanEnd => return,
        StreamBoundary::Date(month) => return check_date(errors, field, date, *month),
        StreamBoundary::AtRetirement(person) => (person, "the retirement"),
        StreamBoundary::AtDeath(person) => (person, "the death"),
        StreamBoundary::AtAge(person, age) => {
            if *age > MAX_AGE {
                errors.push(err(
                    field,
                    &format!("{what} must be an age of {MAX_AGE} or less (got {age})."),
                ));
            }
            (person, "an age")
        }
    };
    if plan.person(person).is_none() {
        errors.push(err(
            field,
            &format!("{what} is pinned to {event} of someone who isn't in the plan."),
        ));
    }
}

fn validate_people(plan: &Plan, errors: &mut Vec<ValidationError>) {
    if plan.people.is_empty() {
        errors.push(err("people", "A plan needs at least one person."));
    }

    let mut seen_person_ids = HashSet::new();
    for (i, person) in plan.people.iter().enumerate() {
        if !seen_person_ids.insert(person.id.as_str()) {
            errors.push(err(
                &format!("people[{i}].id"),
                &format!("Duplicate person id \"{}\".", person.id),
            ));
        }
        check_date(
            errors,
            &format!("people[{i}].birth"),
            &format!("{}'s birth date", person.name),
            person.birth,
        );
        check_date(
            errors,
            &format!("people[{i}].retirement"),
            &format!("{}'s retirement date", person.name),
            person.retirement,
        );
        if person.retirement.month_index() <= person.birth.month_index() {
            errors.push(err(
                &format!("people[{i}].retirement"),
                &format!(
                    "{}'s retirement date must be after their birth date.",
                    person.name
                ),
            ));
        }
    }
}

/// The projection ends with the last death, so a plan nobody outlives its
/// start has no years in it and reports that the money never ran out. A
/// refresh moves the start forward by itself, so no edit is needed to get
/// here.
///
/// Run straight after the people, and only once they and the plan start have
/// passed: a mistyped year would otherwise be reported twice.
fn check_someone_is_alive(plan: &Plan, errors: &mut Vec<ValidationError>) {
    if !errors.is_empty() || plan.end_month() > plan.sim_config.start {
        return;
    }
    let last = plan
        .people
        .iter()
        .enumerate()
        .max_by_key(|(_, p)| p.month_at_age(p.life_expectancy_age));
    if let Some((i, person)) = last {
        errors.push(err(
            &format!("people[{i}].life_expectancy_age"),
            &format!(
                "{name}, the last person on this plan, reaches their life expectancy of {age} by \
                 the time the plan starts, so there are no years to project. Raise \"Life \
                 expectancy (age)\" for {name} under Inputs → People.",
                name = person.name,
                age = person.life_expectancy_age,
            ),
        ));
    }
}

/// A rate of -100% a year empties whatever it applies to, and below that a
/// part-year of it is not a number. `what` names the rate with its owner,
/// and `fix` says how to change one the screen doesn't show.
fn check_rate(errors: &mut Vec<ValidationError>, field: &str, what: &str, fix: &str, rate: f64) {
    if rate <= -1.0 {
        errors.push(err(
            field,
            &format!(
                "{what} {:.0}% a year — it has to be above -100%.{fix}",
                rate * 100.0
            ),
        ));
    }
}

fn check_growth(
    errors: &mut Vec<ValidationError>,
    field: &str,
    what: &str,
    control: &str,
    growth: GrowthRule,
) {
    let GrowthRule::Fixed(rate) = growth else {
        return;
    };
    let fix = format!(" {control}, or correct \"growth\" in the plan file.");
    if rate.is_finite() {
        check_rate(errors, field, what, &fix, rate);
    } else {
        // Said here rather than by `check_numbers`, whose "enter it again"
        // has no field to point at.
        errors.push(err(
            field,
            &format!("{what} a rate that isn't a usable number.{fix}"),
        ));
    }
}

fn validate_accounts(plan: &Plan, errors: &mut Vec<ValidationError>) {
    let mut seen_account_ids = HashSet::new();
    for (i, account) in plan.accounts.iter().enumerate() {
        if !seen_account_ids.insert(account.id.as_str()) {
            errors.push(err(
                &format!("accounts[{i}].id"),
                &format!("Duplicate account id \"{}\".", account.id),
            ));
        }
        if plan.person(&account.owner).is_none() {
            errors.push(err(
                &format!("accounts[{i}].owner"),
                &format!(
                    "\"{}\" has no owner — pick one of the people on this plan.",
                    account.name
                ),
            ));
        }
        if account.balance < 0.0 {
            errors.push(err(
                &format!("accounts[{i}].balance"),
                &format!("\"{}\" balance can't be negative.", account.name),
            ));
        }
        // Basis is read on these two kinds only, so a stray figure left on
        // any other changes nothing and is let be.
        let basis = match account.kind {
            AccountKind::Taxable => Some("cost basis"),
            AccountKind::Roth => Some("contributions to date"),
            _ => None,
        };
        if let (Some(basis), Some(..0.0)) = (basis, account.cost_basis) {
            errors.push(err(
                &format!("accounts[{i}].cost_basis"),
                &format!("\"{}\" {basis} can't be negative.", account.name),
            ));
        }
        if let AllocationRef::FixedRate(rate) = account.allocation {
            check_rate(
                errors,
                &format!("accounts[{i}].allocation"),
                &format!("\"{}\"'s fixed rate is", account.name),
                "",
                rate,
            );
        }
        // The two axes have to agree on which statutory buckets are even
        // meaningful for a given tax treatment: an uncapped account (taxable
        // brokerage, savings) draws on no bucket, an HSA only ever draws on
        // its own bucket, and a pre-tax or Roth retirement account is a free
        // choice among the buckets built for it. Everything within a kind's
        // set (a Roth 401(k), a traditional IRA) stays a free choice, which
        // is the point of keeping the two axes separate.
        let allowed: &[PlanType] = match account.kind {
            AccountKind::Taxable | AccountKind::Savings => &[PlanType::None],
            AccountKind::TraditionalPreTax => &[
                PlanType::EmployerPlan,
                PlanType::Ira,
                PlanType::Plan457b,
                PlanType::SepIra,
                PlanType::SimpleIra,
            ],
            AccountKind::Roth => &[PlanType::EmployerPlan, PlanType::Ira, PlanType::Plan457b],
            AccountKind::Hsa => &[PlanType::Hsa, PlanType::HsaFamily],
        };
        if !allowed.contains(&account.plan_type) {
            errors.push(err(
                &format!("accounts[{i}].plan_type"),
                &if account.plan_type == PlanType::None {
                    format!(
                        "\"{}\" is a retirement account, so it needs a plan type.",
                        account.name
                    )
                } else {
                    format!(
                        "\"{}\"'s plan type doesn't match its account type.",
                        account.name
                    )
                },
            ));
        }
        // One id space across the recurring and one-time entries.
        let mut seen_entry_ids = HashSet::new();
        validate_contributions(plan, i, account, &mut seen_entry_ids, errors);
        validate_one_time_contributions(plan, i, account, &mut seen_entry_ids, errors);
        validate_employer_match(plan, i, account, errors);
    }
}

/// The recurring contributions on `plan.accounts[i]`.
fn validate_contributions<'a>(
    plan: &Plan,
    i: usize,
    account: &'a Account,
    seen_entry_ids: &mut HashSet<&'a str>,
    errors: &mut Vec<ValidationError>,
) {
    let owner = plan.person(&account.owner);
    for (j, entry) in account.contributions.iter().enumerate() {
        let field = |leaf: &str| format!("accounts[{i}].contributions[{j}].{leaf}");
        if !seen_entry_ids.insert(entry.id.as_str()) {
            errors.push(err(
                &field("id"),
                &format!(
                    "\"{}\" has two contributions with the id \"{}\".",
                    account.name, entry.id
                ),
            ));
        }
        match entry.rule {
            ContributionRule::FlatAmount { amount, .. } if amount < 0.0 => errors.push(err(
                &field("rule"),
                &format!("\"{}\" can't contribute a negative amount.", account.name),
            )),
            ContributionRule::PercentOfSalary { percent, .. }
                if !(0.0..=1.0).contains(&percent) =>
            {
                errors.push(err(
                    &field("rule"),
                    &format!(
                        "\"{}\" contributes {:.0}% of salary — it has to be between 0% and 100%.",
                        account.name,
                        percent * 100.0
                    ),
                ))
            }
            // A step-up that cannot step, or one whose cap sits below
            // where it starts, is a silent no-op — the user typed an
            // escalation and would get a flat percentage forever.
            ContributionRule::PercentOfSalary {
                percent,
                step_up: Some(step_up),
            } => {
                if step_up.points_per_year <= 0.0 {
                    errors.push(err(
                        &field("rule"),
                        &format!(
                            "\"{}\"'s contribution steps up by {:.1} points a year — it has to go up by more than zero.",
                            account.name,
                            step_up.points_per_year * 100.0
                        ),
                    ));
                }
                if step_up.cap < percent {
                    errors.push(err(
                        &field("rule"),
                        &format!(
                            "\"{}\" starts at {:.0}% of salary and steps up to {:.0}% — the ceiling can't be below the starting percentage.",
                            account.name,
                            percent * 100.0,
                            step_up.cap * 100.0
                        ),
                    ));
                } else if step_up.cap > 1.0 {
                    errors.push(err(
                        &field("rule"),
                        &format!(
                            "\"{}\"'s contribution steps up to {:.0}% of salary — it can't go past 100%.",
                            account.name,
                            step_up.cap * 100.0
                        ),
                    ));
                }
            }
            ContributionRule::FederalMaximum if account.plan_type == PlanType::None => {
                errors.push(err(
                    &field("rule"),
                    &format!(
                        "\"{}\" has no federal maximum — a taxable brokerage is uncapped.",
                        account.name
                    ),
                ))
            }
            _ => {}
        }
        if let ContributionRule::FlatAmount { growth, .. } = entry.rule {
            check_growth(
                errors,
                &field("rule.growth"),
                &format!("\"{}\"'s contribution grows by", account.name),
                "Set \"Grows with\" to Inflation",
                growth,
            );
        }
        for (boundary, edge) in [(&entry.start, "start"), (&entry.end, "end")] {
            let what = format!("\"{}\"'s contribution {edge}", account.name);
            check_when(
                errors,
                plan,
                &field(edge),
                &what,
                &format!("{what} date"),
                boundary,
            );
        }
        if let Some(owner) = owner {
            if outlives_the_job(plan, account, &entry.end) {
                errors.push(err(
                    &field("end"),
                    &format!(
                        "\"{}\" is an employer plan, so contributions to it can't continue after {} retires.",
                        account.name, owner.name
                    ),
                ));
            }
        }
    }
}

/// Whether a contribution to `account` ending at `end` would go on after its
/// owner retires, on an account where it can't.
///
/// Money into an employer's plan comes out of a paycheck from that employer,
/// so an entry cannot outlive the owner's retirement. IRAs and HSAs are
/// deliberately left alone: a spousal IRA on the working spouse's compensation
/// and an HSA under HDHP coverage are both real after one's own retirement.
pub(super) fn outlives_the_job(plan: &Plan, account: &Account, end: &StreamBoundary) -> bool {
    let needs_employer = matches!(
        account.plan_type,
        PlanType::EmployerPlan | PlanType::Plan457b | PlanType::SimpleIra | PlanType::SepIra
    );
    let Some(owner) = plan.person(&account.owner).filter(|_| needs_employer) else {
        return false;
    };
    let retirement = owner.retirement.month_index();
    match end {
        StreamBoundary::PlanStart => false,
        StreamBoundary::PlanEnd | StreamBoundary::AtDeath(_) => true,
        StreamBoundary::Date(date) => date.month_index() > retirement,
        StreamBoundary::AtRetirement(other) => plan
            .person(other)
            .is_some_and(|p| p.retirement.month_index() > retirement),
        StreamBoundary::AtAge(other, age) => plan
            .person(other)
            .is_some_and(|p| p.month_at_age(*age).month_index() > retirement),
    }
}

/// Whether money from outside the plan can go into `account`: only a brokerage
/// or a savings account, which cap nothing. The same two can take reinvested
/// cash.
pub(super) fn takes_outside_money(account: &Account) -> bool {
    matches!(account.kind, AccountKind::Taxable | AccountKind::Savings)
}

fn validate_one_time_contributions<'a>(
    plan: &Plan,
    i: usize,
    account: &'a Account,
    seen_entry_ids: &mut HashSet<&'a str>,
    errors: &mut Vec<ValidationError>,
) {
    // One-time contributions: money from outside the plan. Every account
    // but a brokerage or a savings account caps what can go in each year,
    // and a lump sum held to that cap would silently lose the rest.
    for (j, entry) in account.one_time_contributions.iter().enumerate() {
        let field = |leaf: &str| format!("accounts[{i}].one_time_contributions[{j}].{leaf}");
        // Named in the message when it has a name: "House sale" says
        // which entry far better than its position in a list does.
        let (what, what_mid) = match entry.name.trim() {
            "" => (
                "A one-time contribution".to_string(),
                "a one-time contribution".to_string(),
            ),
            name => (format!("\"{name}\""), format!("\"{name}\"")),
        };
        // One id space with the recurring entries above: the editor and
        // the Refresh screen find an entry by its account and id.
        if !seen_entry_ids.insert(entry.id.as_str()) {
            errors.push(err(
                &field("id"),
                &format!(
                    "\"{}\" has two contributions with the id \"{}\".",
                    account.name, entry.id
                ),
            ));
        }
        if !takes_outside_money(account) {
            errors.push(err(
                &format!("accounts[{i}].one_time_contributions[{j}]"),
                &format!(
                    "{what} can't go into \"{}\" — it caps what can go in each year, so money from outside the plan can only land in a brokerage or savings account.",
                    account.name
                ),
            ));
        }
        if entry.amount < 0.0 {
            errors.push(err(
                &field("amount"),
                &format!(
                    "{what} into \"{}\" can't be a negative amount.",
                    account.name
                ),
            ));
        }
        check_growth(
            errors,
            &field("growth"),
            &format!("{what} into \"{}\" grows by", account.name),
            "Set \"Amount is in\" to \"Today's dollars\"",
            entry.growth,
        );
        match &entry.date {
            // The plan start moves forward each time the balances are
            // refreshed, past money the new balances already hold — so
            // the same lump sum would land a second time.
            StreamBoundary::PlanStart => errors.push(err(
                &field("date"),
                &format!(
                    "{what} into \"{}\" needs a month or a retirement to land on — the plan start moves each time balances are refreshed.",
                    account.name
                ),
            )),
            // The horizon is exclusive: nothing is projected at or after
            // it, so this would never land.
            StreamBoundary::PlanEnd => errors.push(err(
                &field("date"),
                &format!(
                    "{what} into \"{}\" can't land at the plan end — nothing is projected after it.",
                    account.name
                ),
            )),
            _ => {}
        }
        let label = format!("The date of {what_mid} into \"{}\"", account.name);
        check_when(errors, plan, &field("date"), &label, &label, &entry.date);
    }
}

/// What the employer adds to `plan.accounts[i]`, if anything.
fn validate_employer_match(
    plan: &Plan,
    i: usize,
    account: &Account,
    errors: &mut Vec<ValidationError>,
) {
    if let Some(employer) = &account.employer_match {
        let field = format!("accounts[{i}].employer_match");
        if account.plan_type != PlanType::EmployerPlan {
            errors.push(err(
                &field,
                &format!(
                    "\"{}\" isn't an employer plan, so it can't have employer contributions.",
                    account.name
                ),
            ));
        }
        // A plan whose employer adds a flat percent of salary needs no
        // tiers at all, so "no tiers" is only an error when there is no
        // non-elective share either — the employer band would then be
        // switched on and paying nothing.
        if employer.tiers.is_empty() && employer.nonelective_percent <= 0.0 {
            errors.push(err(
                &field,
                &format!(
                    "\"{}\" has employer contributions that add nothing — set a percent the employer adds, a match tier, or turn them off.",
                    account.name
                ),
            ));
        }
        if employer.nonelective_percent < 0.0 || employer.nonelective_percent > 1.0 {
            errors.push(err(
                &field,
                &format!(
                    "\"{}\" has the employer adding {:.0}% of salary — it has to be between 0% and 100%.",
                    account.name,
                    employer.nonelective_percent * 100.0
                ),
            ));
        }
        // Tiers are consecutive slices of salary, so together they cannot
        // cover more than the whole of it.
        let covered: f64 = employer.tiers.iter().map(|t| t.employee_percent).sum();
        if covered > 1.0 + 1e-9 {
            errors.push(err(
                &field,
                &format!(
                    "\"{}\" matches on {:.0}% of salary in total — the tiers can't add up to more than 100%.",
                    account.name,
                    covered * 100.0
                ),
            ));
        }
        for tier in &employer.tiers {
            if tier.employee_percent <= 0.0 || tier.employee_percent > 1.0 {
                errors.push(err(
                    &field,
                    &format!(
                        "\"{}\" has a match tier covering {:.0}% of salary — it has to be above 0% and at most 100%.",
                        account.name,
                        tier.employee_percent * 100.0
                    ),
                ));
            }
            if tier.match_percent < 0.0 {
                errors.push(err(
                    &field,
                    &format!(
                        "\"{}\" has a match tier paying a negative rate.",
                        account.name
                    ),
                ));
            }
        }
        if let Some(problem) = deposit_problem(plan, account, employer) {
            errors.push(err(&format!("{field}.deposit_into"), &problem));
        }
    }
}

/// Why the account `employer` names can't take the money it adds for
/// `account`, if it names one.
///
/// A named receiving account (#175) has to be somewhere the employer could
/// actually pay: one of the same person's employer plans, of the kind the
/// money goes in as. The kind is the tax treatment, so a mismatch would
/// quietly turn pre-tax dollars into Roth ones or the reverse.
pub(super) fn deposit_problem(
    plan: &Plan,
    account: &Account,
    employer: &EmployerMatch,
) -> Option<String> {
    let id = employer.deposit_into.as_ref()?;
    let (wanted, label) = match employer.destination {
        MatchDestination::PreTax => (AccountKind::TraditionalPreTax, "pre-tax"),
        MatchDestination::Roth => (AccountKind::Roth, "Roth"),
    };
    match plan.accounts.iter().find(|a| &a.id == id) {
        None => Some(format!(
            "\"{}\" pays its employer contributions into an account this plan doesn't have.",
            account.name
        )),
        Some(target)
            if target.owner != account.owner || target.plan_type != PlanType::EmployerPlan =>
        {
            Some(format!(
                "\"{}\" can't receive the employer contributions from \"{}\" — it has to be one of the same person's employer plans.",
                target.name, account.name
            ))
        }
        Some(target) if target.kind != wanted => Some(format!(
            "\"{}\" puts its employer money in as {label}, but \"{}\" isn't a {label} account.",
            account.name, target.name,
        )),
        Some(_) => None,
    }
}

fn validate_streams(plan: &Plan, errors: &mut Vec<ValidationError>) {
    let mut seen_stream_ids = HashSet::new();
    for (i, stream) in plan.streams.iter().enumerate() {
        if !seen_stream_ids.insert(stream.id.as_str()) {
            errors.push(err(
                &format!("streams[{i}].id"),
                &format!("Duplicate stream id \"{}\".", stream.id),
            ));
        }
        // A pension's amount is read as its first payment; an expense has
        // no first payment to read it as, so the kind would silently move
        // when its growth starts.
        if stream.kind == StreamKind::Pension && stream.direction != StreamDirection::Income {
            errors.push(err(
                &format!("streams[{i}].direction"),
                &format!("\"{}\" is a pension, so it must be income.", stream.name),
            ));
        }
        if let Some(percentage) = stream.survivor_percentage {
            if !(0.0..=1.0).contains(&percentage) {
                errors.push(err(
                    &format!("streams[{i}].survivor_percentage"),
                    &format!(
                        "\"{}\"'s survivor percentage must be between 0% and 100%.",
                        stream.name
                    ),
                ));
            }
            // Without an owner there is no death for the continuation to
            // start at, so the setting would silently do nothing.
            if stream.owner.is_none() {
                errors.push(err(
                    &format!("streams[{i}].survivor_percentage"),
                    &format!(
                        "\"{}\" has a survivor percentage but no owner — it needs one whose death the survivor share starts at.",
                        stream.name
                    ),
                ));
            }
        }
        if stream.annual_amount < 0.0 {
            errors.push(err(
                &format!("streams[{i}].annual_amount"),
                &format!(
                    "\"{}\" can't have a negative amount — enter zero or more.",
                    stream.name
                ),
            ));
        }
        // A stream is listed under its owner, or under the household when it
        // has none, so one naming anybody else is on no screen.
        if stream
            .owner
            .as_deref()
            .is_some_and(|o| plan.person(o).is_none())
        {
            errors.push(err(
                &format!("streams[{i}].owner"),
                &format!(
                    "\"{}\" belongs to someone who isn't in the plan — correct its \"owner\" in \
                     the plan file, or delete the entry there.",
                    stream.name
                ),
            ));
        }
        let field = format!("streams[{i}].growth");
        if stream.kind == StreamKind::Pension {
            // A pension's card offers its rate directly, as "COLA".
            match stream.growth {
                GrowthRule::Fixed(rate) if rate.is_finite() => {
                    let what = format!("\"{}\"'s COLA is", stream.name);
                    check_rate(errors, &field, &what, "", rate);
                }
                GrowthRule::Fixed(_) => errors.push(err(
                    &field,
                    &format!(
                        "\"{}\"'s COLA isn't a usable number. Enter it again, or correct \
                         \"growth\" in the plan file.",
                        stream.name
                    ),
                )),
                _ => {}
            }
        } else {
            check_growth(
                errors,
                &field,
                &format!("\"{}\" grows by", stream.name),
                "Set \"Grows with\" to Inflation",
                stream.growth,
            );
        }
        for (boundary, edge) in [(&stream.start, "start"), (&stream.end, "end")] {
            let what = format!("\"{}\"'s {edge}", stream.name);
            check_when(
                errors,
                plan,
                &format!("streams[{i}].{edge}"),
                &what,
                &format!("{what} date"),
                boundary,
            );
        }
    }
}

fn validate_social_security(plan: &Plan, errors: &mut Vec<ValidationError>) {
    let mut seen_ss_ids = HashSet::new();
    for (i, ss) in plan.social_security.iter().enumerate() {
        if !seen_ss_ids.insert(ss.id.as_str()) {
            errors.push(err(
                &format!("social_security[{i}].id"),
                &format!("Duplicate Social Security benefit id \"{}\".", ss.id),
            ));
        }
        if plan.person(&ss.owner).is_none() {
            errors.push(err(
                &format!("social_security[{i}].owner"),
                "This benefit has no owner — pick one of the people on this plan.",
            ));
        }
        if !(62..=70).contains(&ss.claiming_age) {
            errors.push(err(
                &format!("social_security[{i}].claiming_age"),
                "Claiming age must be between 62 and 70.",
            ));
        }
        // Only an explicit override is checked: `None` derives from the
        // birth year off SSA's own table, which is valid by construction.
        if let Some(fra) = ss.full_retirement_age {
            if !(60..=70).contains(&fra.years) {
                errors.push(err(
                    &format!("social_security[{i}].full_retirement_age"),
                    "Full retirement age must be between 60 and 70.",
                ));
            }
            if fra.months > 11 {
                errors.push(err(
                    &format!("social_security[{i}].full_retirement_age"),
                    "The months part of full retirement age must be between 0 and 11.",
                ));
            }
        }
        if ss.benefit_at_fra < 0.0 {
            errors.push(err(
                &format!("social_security[{i}].benefit_at_fra"),
                "Benefit at full retirement age can't be negative.",
            ));
        }
        if let Some(rate) = ss.cola_override {
            if rate <= -1.0 {
                errors.push(err(
                    &format!("social_security[{i}].cola_override"),
                    "COLA override can't be -100% or lower.",
                ));
            }
        }
    }
}

fn validate_assumptions(plan: &Plan, errors: &mut Vec<ValidationError>) {
    if plan.assumptions.state_tax.standard_deduction < 0.0 {
        errors.push(err(
            "assumptions.state_tax.standard_deduction",
            "State standard deduction can't be negative.",
        ));
    }
    let brackets = &plan.assumptions.state_tax.brackets;
    if brackets.is_empty() {
        errors.push(err(
            "assumptions.state_tax.brackets",
            "State tax needs at least one bracket.",
        ));
    } else {
        let mut prev_up_to = 0.0;
        let last = brackets.len() - 1;
        for (i, bracket) in brackets.iter().enumerate() {
            if !(0.0..=1.0).contains(&bracket.rate) {
                errors.push(err(
                    &format!("assumptions.state_tax.brackets[{i}].rate"),
                    "Bracket rate must be between 0% and 100%.",
                ));
            }
            match bracket.up_to {
                Some(_) if i == last => {
                    errors.push(err(
                        &format!("assumptions.state_tax.brackets[{i}].up_to"),
                        "The last bracket must be unbounded.",
                    ));
                }
                Some(up_to) => {
                    if up_to <= prev_up_to {
                        errors.push(err(
                            &format!("assumptions.state_tax.brackets[{i}].up_to"),
                            "Brackets must have strictly ascending thresholds.",
                        ));
                    }
                    prev_up_to = up_to;
                }
                None if i != last => {
                    errors.push(err(
                        &format!("assumptions.state_tax.brackets[{i}].up_to"),
                        "Only the last bracket may be unbounded.",
                    ));
                }
                None => {}
            }
        }
    }
    if plan.assumptions.inflation <= -1.0 {
        errors.push(err(
            "assumptions.inflation",
            "Inflation can't be -100% or lower.",
        ));
    }
    if !(0.0..=1.0).contains(&plan.assumptions.survivor_expense_factor) {
        errors.push(err(
            "assumptions.survivor_expense_factor",
            "Surviving-household spending must be between 0% and 100% of the household's.",
        ));
    }
    if plan.assumptions.social_security_cola <= -1.0 {
        errors.push(err(
            "assumptions.social_security_cola",
            "Social Security COLA can't be -100% or lower.",
        ));
    }
    if !(0.0..1.0).contains(&plan.assumptions.dividend_yield) {
        errors.push(err(
            "assumptions.dividend_yield",
            "Dividend yield must be at least 0% and below 100%.",
        ));
    }
    if let Some(cut) = &plan.assumptions.social_security_reduction {
        check_date(
            errors,
            "assumptions.social_security_reduction.from",
            "The date the Social Security cut starts",
            cut.from,
        );
        if !(0.0..=1.0).contains(&cut.payable_fraction) {
            errors.push(err(
                "assumptions.social_security_reduction",
                "The share of Social Security still paid must be between 0% and 100%.",
            ));
        }
    }
    let returns = plan.assumptions.strategy_returns;
    for (field, label, rate) in [
        (
            "very_aggressive",
            "Very Aggressive",
            returns.very_aggressive,
        ),
        ("aggressive", "Aggressive", returns.aggressive),
        ("moderate", "Moderate", returns.moderate),
        ("conservative", "Conservative", returns.conservative),
        (
            "very_conservative",
            "Very Conservative",
            returns.very_conservative,
        ),
    ] {
        if rate <= -1.0 {
            errors.push(err(
                &format!("assumptions.strategy_returns.{field}"),
                &format!("{label} return can't be -100% or lower."),
            ));
        }
    }
    // A negative stddev would invert `StochasticReturns`' market shock,
    // quietly turning every bad year into a good one. An upper bound of
    // 100% keeps a fat-fingered entry from producing a fan wide enough to
    // look like a rendering bug.
    let volatility = plan.assumptions.strategy_volatility;
    for (field, label, stddev) in [
        (
            "very_aggressive",
            "Very Aggressive",
            volatility.very_aggressive,
        ),
        ("aggressive", "Aggressive", volatility.aggressive),
        ("moderate", "Moderate", volatility.moderate),
        ("conservative", "Conservative", volatility.conservative),
        (
            "very_conservative",
            "Very Conservative",
            volatility.very_conservative,
        ),
    ] {
        if !(0.0..=1.0).contains(&stddev) {
            errors.push(err(
                &format!("assumptions.strategy_volatility.{field}"),
                &format!("{label} volatility must be between 0% and 100%."),
            ));
        }
    }
    if let Some(problem) = reinvest_problem(plan) {
        errors.push(err("assumptions.reinvest_into", &problem));
    }
    if let Some(from) = &plan.assumptions.sweep_surplus_from {
        check_when(
            errors,
            plan,
            "assumptions.sweep_surplus_from",
            "\"Invest leftover cash from\"",
            "The \"Invest leftover cash from\" date",
            from,
        );
    }
}

/// Why the account named for reinvested cash can't take it, if one is named.
///
/// Taxable and Savings are the two kinds with no statutory cap and no pre-tax
/// character to protect: reinvesting into any other kind would either violate
/// its contribution limit or quietly convert already-taxed cash into pre-tax
/// dollars.
pub(super) fn reinvest_problem(plan: &Plan) -> Option<String> {
    let id = plan.assumptions.reinvest_into.as_ref()?;
    match plan.accounts.iter().find(|a| &a.id == id) {
        None => {
            Some("The reinvestment destination doesn't match any account on this plan.".to_string())
        }
        Some(account) if !takes_outside_money(account) => Some(format!(
            "\"{}\" isn't a taxable or savings account, so it can't receive reinvested cash.",
            account.name
        )),
        Some(_) => None,
    }
}

/// An ordered drawdown has to say what happens from plan start, and every
/// account and person it names has to exist — an entry naming a deleted
/// account would otherwise quietly drop out of the stack.
fn validate_phases(plan: &Plan, phases: &[DrawdownPhase], errors: &mut Vec<ValidationError>) {
    let field = "assumptions.drawdown";

    let Some(first) = phases.first() else {
        errors.push(err(field, "An ordered drawdown needs at least one phase."));
        return;
    };
    if first.start != PhaseStart::Boundary(StreamBoundary::PlanStart) {
        errors.push(err(
            &format!("{field}[0].start"),
            &format!(
                "\"{}\" is the first phase, so it has to start at the start of the plan.",
                first.name
            ),
        ));
    }

    let mut seen_ids = HashSet::new();
    for (i, phase) in phases.iter().enumerate() {
        let at = format!("{field}[{i}]");
        if !seen_ids.insert(phase.id.as_str()) {
            errors.push(err(
                &format!("{at}.id"),
                &format!("Duplicate phase id \"{}\".", phase.id),
            ));
        }
        let person = match &phase.start {
            PhaseStart::PenaltyFree(person)
            | PhaseStart::Boundary(
                StreamBoundary::AtRetirement(person)
                | StreamBoundary::AtDeath(person)
                | StreamBoundary::AtAge(person, _),
            ) => Some(person),
            PhaseStart::Boundary(_) => None,
        };
        if person.is_some_and(|p| plan.person(p).is_none()) {
            errors.push(err(
                &format!("{at}.start"),
                &format!(
                    "\"{}\" starts at a date of someone who isn't in the plan.",
                    phase.name
                ),
            ));
        } else if let PhaseStart::Boundary(boundary) = &phase.start {
            let what = format!("\"{}\"'s start", phase.name);
            check_when(
                errors,
                plan,
                &format!("{at}.start"),
                &what,
                &format!("{what} date"),
                boundary,
            );
        }

        if let PhaseRule::MagiTarget { target } = phase.rule {
            if !target.is_finite() || target < 0.0 {
                errors.push(err(
                    &format!("{at}.rule"),
                    &format!("\"{}\" needs a MAGI target of zero or more.", phase.name),
                ));
            }
        }

        let mut seen_sources = HashSet::new();
        for (j, entry) in phase.stack.iter().enumerate() {
            let at = format!("{at}.stack[{j}]");
            if !seen_sources.insert(format!("{:?}", entry.source)) {
                errors.push(err(
                    &at,
                    &format!("\"{}\" lists the same source twice.", phase.name),
                ));
            }
            if let StackSource::Account(id) = &entry.source {
                if !plan.accounts.iter().any(|a| &a.id == id) {
                    errors.push(err(
                        &at,
                        &format!(
                            "\"{}\" draws from an account that isn't on this plan.",
                            phase.name
                        ),
                    ));
                }
            }
            if !entry.floor.is_finite() || entry.floor < 0.0 {
                errors.push(err(
                    &format!("{at}.floor"),
                    "A balance to keep can't be negative.",
                ));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{StreamDirection, StreamKind};
    use crate::model::FullRetirementAge;
    use crate::presets::seed_plan;

    #[test]
    fn seed_plan_is_valid() {
        assert!(seed_plan().validate().is_empty());
    }

    #[test]
    fn catches_empty_people() {
        let mut plan = seed_plan();
        plan.people.clear();
        let errors = plan.validate();
        assert!(errors.iter().any(|e| e.field == "people"));
    }

    #[test]
    fn catches_duplicate_person_id() {
        let mut plan = seed_plan();
        let dup = plan.people[0].clone();
        let dup_index = plan.people.len();
        plan.people.push(dup);
        let errors = plan.validate();
        assert!(errors
            .iter()
            .any(|e| e.field == format!("people[{dup_index}].id")));
    }

    #[test]
    fn catches_retirement_before_birth() {
        let mut plan = seed_plan();
        plan.people[0].retirement = plan.people[0].birth;
        let errors = plan.validate();
        assert!(errors.iter().any(|e| e.field == "people[0].retirement"));
    }

    #[test]
    fn catches_unknown_account_owner() {
        let mut plan = seed_plan();
        plan.accounts[0].owner = "nobody".to_string();
        let errors = plan.validate();
        assert!(errors.iter().any(|e| e.field == "accounts[0].owner"));
    }

    #[test]
    fn catches_negative_balance() {
        let mut plan = seed_plan();
        plan.accounts[0].balance = -1.0;
        let errors = plan.validate();
        assert!(errors.iter().any(|e| e.field == "accounts[0].balance"));
    }

    #[test]
    fn catches_duplicate_account_and_stream_ids() {
        let mut plan = seed_plan();
        let dup_account = plan.accounts[0].clone();
        let account_dup_index = plan.accounts.len();
        plan.accounts.push(dup_account);
        let dup_stream = plan.streams[0].clone();
        let stream_dup_index = plan.streams.len();
        plan.streams.push(dup_stream);
        let errors = plan.validate();
        assert!(errors
            .iter()
            .any(|e| e.field == format!("accounts[{account_dup_index}].id")));
        assert!(errors
            .iter()
            .any(|e| e.field == format!("streams[{stream_dup_index}].id")));
    }

    #[test]
    fn catches_out_of_range_month() {
        // Reachable because serde builds YearMonth field-by-field and never
        // calls YearMonth::new, so its 1..=12 assert does not apply.
        let mut plan = seed_plan();
        plan.people[0].birth.month = 85;
        let errors = plan.validate();
        assert!(errors
            .iter()
            .any(|e| e.field == "people[0].birth" && e.message.contains("invalid month")));
    }

    #[test]
    fn catches_absurd_year() {
        // A stray digit while typing a year previously reached the engine and
        // made simulate() allocate a period per year to the plan end.
        let mut plan = seed_plan();
        plan.people[0].birth.year = 198_308;
        let errors = plan.validate();
        assert!(errors.iter().any(|e| e.field == "people[0].birth"));
    }

    #[test]
    fn catches_bad_dates_on_streams_and_sim_start() {
        let mut plan = seed_plan();
        plan.sim_config.start.month = 0;
        plan.streams[0].start = super::StreamBoundary::Date(super::YearMonth {
            year: 12,
            month: 13,
        });
        let errors = plan.validate();
        assert!(errors.iter().any(|e| e.field == "sim_config.start"));
        assert!(errors.iter().any(|e| e.field == "streams[0].start"));
    }

    /// An employer plan is funded from a paycheck, so an entry on one cannot
    /// run past the owner's retirement in any of the ways an end can.
    #[test]
    fn rejects_an_employer_plan_contribution_past_the_owners_retirement() {
        use crate::model::{StreamBoundary, YearMonth};
        let i = plan_index_of(&seed_plan(), "alex-401k");
        let alex_retires = seed_plan().people[0].retirement;
        for end in [
            StreamBoundary::PlanEnd,
            StreamBoundary::AtDeath("alex".to_string()),
            StreamBoundary::Date(alex_retires.add_months(1)),
            // Jordan retires four years after Alex.
            StreamBoundary::AtRetirement("jordan".to_string()),
        ] {
            let mut plan = seed_plan();
            plan.accounts[i].contributions[0].end = end.clone();
            let errors = plan.validate();
            assert!(
                errors
                    .iter()
                    .any(|e| e.field == format!("accounts[{i}].contributions[0].end")),
                "{end:?} should be rejected on an employer plan: {errors:?}"
            );
        }
        // Ending at or before the owner's own retirement is fine.
        for end in [
            StreamBoundary::AtRetirement("alex".to_string()),
            StreamBoundary::Date(alex_retires),
            StreamBoundary::Date(YearMonth::new(2030, 1)),
        ] {
            let mut plan = seed_plan();
            plan.accounts[i].contributions[0].end = end.clone();
            assert!(
                plan.validate().is_empty(),
                "{end:?} should be accepted: {:?}",
                plan.validate()
            );
        }
    }

    /// A spousal IRA is funded on the working spouse's compensation, so an
    /// IRA entry may outlive its owner's retirement.
    #[test]
    fn accepts_an_ira_contribution_past_the_owners_retirement() {
        use crate::model::StreamBoundary;
        let mut plan = seed_plan();
        let i = plan_index_of(&plan, "jordan-roth");
        plan.accounts[i].contributions[0].end = StreamBoundary::PlanEnd;
        assert!(plan.validate().is_empty(), "{:?}", plan.validate());
    }

    #[test]
    fn catches_bad_contribution_dates_and_duplicate_entry_ids() {
        use crate::model::{StreamBoundary, YearMonth};
        let mut plan = seed_plan();
        plan.accounts[0].contributions[0].start = StreamBoundary::Date(YearMonth {
            year: 12,
            month: 13,
        });
        let dup = plan.accounts[0].contributions[0].clone();
        plan.accounts[0].contributions.push(dup);
        let errors = plan.validate();
        assert!(errors
            .iter()
            .any(|e| e.field == "accounts[0].contributions[0].start"));
        assert!(errors
            .iter()
            .any(|e| e.field == "accounts[0].contributions[1].id"));
    }

    #[test]
    fn catches_bad_contribution_rules_per_entry() {
        use crate::model::{ContributionRule, GrowthRule};
        let mut plan = seed_plan();
        let owner = plan.accounts[0].owner.clone();
        plan.accounts[0]
            .contributions
            .push(crate::model::Contribution::until_retirement(
                "second",
                ContributionRule::FlatAmount {
                    amount: -1.0,
                    growth: GrowthRule::None,
                },
                &owner,
            ));
        let errors = plan.validate();
        assert!(errors
            .iter()
            .any(|e| e.field == "accounts[0].contributions[1].rule"));
        assert!(
            !errors
                .iter()
                .any(|e| e.field == "accounts[0].contributions[0].rule"),
            "the good entry is not blamed: {errors:?}"
        );
    }

    /// The seed plan with one well-formed lump sum on its taxable brokerage,
    /// and that account's index.
    fn plan_with_one_time(date: crate::model::StreamBoundary) -> (crate::model::Plan, usize) {
        use crate::model::{GrowthRule, OneTimeContribution};
        let mut plan = seed_plan();
        let i = plan_index_of(&plan, "taxable-brokerage");
        plan.accounts[i]
            .one_time_contributions
            .push(OneTimeContribution {
                id: "house-sale".to_string(),
                name: "House sale".to_string(),
                amount: 350_000.0,
                growth: GrowthRule::Inflation,
                date,
            });
        (plan, i)
    }

    #[test]
    fn accepts_a_one_time_contribution_into_a_brokerage() {
        use crate::model::{StreamBoundary, YearMonth};
        for date in [
            StreamBoundary::Date(YearMonth::new(2040, 6)),
            StreamBoundary::AtRetirement("alex".to_string()),
        ] {
            let (plan, _) = plan_with_one_time(date.clone());
            assert!(
                plan.validate().is_empty(),
                "{date:?}: {:?}",
                plan.validate()
            );
        }
    }

    /// Everything but a brokerage or a savings account caps what can go in
    /// each year, so a lump sum from outside the plan can't land there.
    #[test]
    fn rejects_a_one_time_contribution_into_a_capped_account() {
        use crate::model::{StreamBoundary, YearMonth};
        let (mut plan, i) = plan_with_one_time(StreamBoundary::Date(YearMonth::new(2040, 6)));
        let entry = plan.accounts[i].one_time_contributions.remove(0);
        let k = plan_index_of(&plan, "alex-401k");
        plan.accounts[k].one_time_contributions.push(entry);
        let errors = plan.validate();
        let error = errors
            .iter()
            .find(|e| e.field == format!("accounts[{k}].one_time_contributions[0]"))
            .unwrap_or_else(|| panic!("a 401(k) can't take outside money: {errors:?}"));
        assert!(
            error.message.contains("\"House sale\""),
            "{}",
            error.message
        );
    }

    #[test]
    fn rejects_a_negative_one_time_contribution() {
        use crate::model::{StreamBoundary, YearMonth};
        let (mut plan, i) = plan_with_one_time(StreamBoundary::Date(YearMonth::new(2040, 6)));
        plan.accounts[i].one_time_contributions[0].amount = -1.0;
        assert!(plan
            .validate()
            .iter()
            .any(|e| e.field == format!("accounts[{i}].one_time_contributions[0].amount")));
    }

    /// `PlanStart` would land again after every refresh, `PlanEnd` never
    /// lands at all, and a nonsense month is caught like any other date.
    #[test]
    fn rejects_one_time_dates_that_cannot_land_exactly_once() {
        use crate::model::{StreamBoundary, YearMonth};
        for date in [
            StreamBoundary::PlanStart,
            StreamBoundary::PlanEnd,
            StreamBoundary::Date(YearMonth {
                year: 2040,
                month: 13,
            }),
        ] {
            let (plan, i) = plan_with_one_time(date.clone());
            assert!(
                plan.validate()
                    .iter()
                    .any(|e| e.field == format!("accounts[{i}].one_time_contributions[0].date")),
                "{date:?} should be rejected: {:?}",
                plan.validate()
            );
        }
    }

    /// Recurring and one-time entries share one id space on an account.
    #[test]
    fn catches_a_one_time_id_that_collides_with_a_recurring_one() {
        use crate::model::{StreamBoundary, YearMonth};
        let (mut plan, i) = plan_with_one_time(StreamBoundary::Date(YearMonth::new(2040, 6)));
        let recurring = plan.accounts[i].contributions[0].id.clone();
        plan.accounts[i].one_time_contributions[0].id = recurring;
        assert!(plan
            .validate()
            .iter()
            .any(|e| e.field == format!("accounts[{i}].one_time_contributions[0].id")));
    }

    fn plan_index_of(plan: &crate::model::Plan, account: &str) -> usize {
        plan.accounts
            .iter()
            .position(|a| a.id == account)
            .expect("seed plan has the account")
    }

    #[test]
    fn accepts_every_valid_month() {
        for month in 1..=12 {
            let mut plan = seed_plan();
            plan.people[0].birth.month = month;
            assert!(
                plan.validate().is_empty(),
                "month {month} should be valid: {:?}",
                plan.validate()
            );
        }
    }

    #[test]
    fn catches_out_of_range_state_bracket_rate() {
        let mut plan = seed_plan();
        plan.assumptions.state_tax.brackets = vec![crate::model::TaxBracket {
            up_to: None,
            rate: 1.5,
        }];
        let errors = plan.validate();
        assert!(errors
            .iter()
            .any(|e| e.field == "assumptions.state_tax.brackets[0].rate"));
    }

    #[test]
    fn catches_non_ascending_state_brackets() {
        let mut plan = seed_plan();
        plan.assumptions.state_tax.brackets = vec![
            crate::model::TaxBracket {
                up_to: Some(50_000.0),
                rate: 0.05,
            },
            crate::model::TaxBracket {
                up_to: Some(20_000.0),
                rate: 0.06,
            },
            crate::model::TaxBracket {
                up_to: None,
                rate: 0.07,
            },
        ];
        let errors = plan.validate();
        assert!(errors
            .iter()
            .any(|e| e.field == "assumptions.state_tax.brackets[1].up_to"));
    }

    #[test]
    fn catches_state_brackets_missing_unbounded_last_rung() {
        let mut plan = seed_plan();
        plan.assumptions.state_tax.brackets = vec![crate::model::TaxBracket {
            up_to: Some(50_000.0),
            rate: 0.05,
        }];
        let errors = plan.validate();
        assert!(errors
            .iter()
            .any(|e| e.field == "assumptions.state_tax.brackets[0].up_to"));
    }

    #[test]
    fn catches_negative_state_standard_deduction() {
        let mut plan = seed_plan();
        plan.assumptions.state_tax.standard_deduction = -1.0;
        let errors = plan.validate();
        assert!(errors
            .iter()
            .any(|e| e.field == "assumptions.state_tax.standard_deduction"));
    }

    #[test]
    fn catches_duplicate_social_security_id() {
        let mut plan = seed_plan();
        let dup = plan.social_security[0].clone();
        let dup_index = plan.social_security.len();
        plan.social_security.push(dup);
        let errors = plan.validate();
        assert!(errors
            .iter()
            .any(|e| e.field == format!("social_security[{dup_index}].id")));
    }

    #[test]
    fn catches_unknown_social_security_owner() {
        let mut plan = seed_plan();
        plan.social_security[0].owner = "nobody".to_string();
        let errors = plan.validate();
        assert!(errors.iter().any(|e| e.field == "social_security[0].owner"));
    }

    #[test]
    fn catches_out_of_range_claiming_age() {
        let mut plan = seed_plan();
        plan.social_security[0].claiming_age = 61;
        let errors = plan.validate();
        assert!(errors
            .iter()
            .any(|e| e.field == "social_security[0].claiming_age"));
    }

    #[test]
    fn catches_out_of_range_full_retirement_age() {
        let mut plan = seed_plan();
        plan.social_security[0].full_retirement_age = Some(FullRetirementAge::new(71, 0));
        let errors = plan.validate();
        assert!(errors
            .iter()
            .any(|e| e.field == "social_security[0].full_retirement_age"));
    }

    #[test]
    fn catches_negative_benefit_at_fra() {
        let mut plan = seed_plan();
        plan.social_security[0].benefit_at_fra = -1.0;
        let errors = plan.validate();
        assert!(errors
            .iter()
            .any(|e| e.field == "social_security[0].benefit_at_fra"));
    }

    #[test]
    fn catches_bad_cola_override() {
        let mut plan = seed_plan();
        plan.social_security[0].cola_override = Some(-1.5);
        let errors = plan.validate();
        assert!(errors
            .iter()
            .any(|e| e.field == "social_security[0].cola_override"));
    }

    #[test]
    fn catches_out_of_range_survivor_expense_factor() {
        let mut plan = seed_plan();
        plan.assumptions.survivor_expense_factor = 1.5;
        let errors = plan.validate();
        assert!(errors
            .iter()
            .any(|e| e.field == "assumptions.survivor_expense_factor"));
    }

    #[test]
    fn catches_out_of_range_social_security_reduction() {
        let mut plan = seed_plan();
        plan.assumptions.social_security_reduction = Some(crate::model::SocialSecurityReduction {
            from: plan.sim_config.start,
            payable_fraction: 1.2,
        });
        let errors = plan.validate();
        assert!(errors
            .iter()
            .any(|e| e.field == "assumptions.social_security_reduction"));
    }

    #[test]
    fn catches_out_of_range_survivor_percentage() {
        let mut plan = seed_plan();
        plan.streams[0].survivor_percentage = Some(1.5);
        let errors = plan.validate();
        assert!(errors
            .iter()
            .any(|e| e.field == "streams[0].survivor_percentage"));
    }

    #[test]
    fn catches_an_impossible_age_boundary() {
        let mut plan = seed_plan();
        let owner = plan.streams[0].owner.clone().expect("an owned stream");
        plan.streams[0].end = super::StreamBoundary::AtAge(owner, 200);
        let errors = plan.validate();
        assert!(errors.iter().any(|e| e.field == "streams[0].end"));
    }

    #[test]
    fn catches_an_age_boundary_pinned_to_nobody() {
        let mut plan = seed_plan();
        plan.streams[0].end = super::StreamBoundary::AtAge("ghost".to_string(), 65);
        let errors = plan.validate();
        assert!(errors.iter().any(|e| e.field == "streams[0].end"));
    }

    #[test]
    fn catches_a_pension_that_is_an_expense() {
        let mut plan = seed_plan();
        let i = plan
            .streams
            .iter()
            .position(|s| s.direction == StreamDirection::Expense)
            .expect("seed plan has an expense");
        plan.streams[i].kind = StreamKind::Pension;
        let errors = plan.validate();
        assert!(errors
            .iter()
            .any(|e| e.field == format!("streams[{i}].direction")));
    }

    /// A survivor share needs an owner: it starts at that person's death.
    #[test]
    fn catches_survivor_percentage_on_an_unowned_stream() {
        let mut plan = seed_plan();
        let i = plan
            .streams
            .iter()
            .position(|s| s.owner.is_none())
            .expect("seed plan has a household stream");
        plan.streams[i].survivor_percentage = Some(0.5);
        let errors = plan.validate();
        assert!(errors
            .iter()
            .any(|e| e.field == format!("streams[{i}].survivor_percentage")));
    }

    #[test]
    fn catches_bad_social_security_cola_assumption() {
        let mut plan = seed_plan();
        plan.assumptions.social_security_cola = -1.5;
        let errors = plan.validate();
        assert!(errors
            .iter()
            .any(|e| e.field == "assumptions.social_security_cola"));
    }

    #[test]
    fn catches_out_of_range_dividend_yield() {
        for bad in [-0.01, 1.0] {
            let mut plan = seed_plan();
            plan.assumptions.dividend_yield = bad;
            let errors = plan.validate();
            assert!(
                errors
                    .iter()
                    .any(|e| e.field == "assumptions.dividend_yield"),
                "{bad} should be rejected"
            );
        }
    }

    /// A negative stddev would panic `Normal::new` inside
    /// `StochasticReturns`, so each strategy is checked by name.
    #[test]
    fn catches_out_of_range_strategy_volatility() {
        let mut plan = seed_plan();
        plan.assumptions.strategy_volatility = plan.assumptions.strategy_volatility.map(|_| -0.1);
        let errors = plan.validate();
        for field in [
            "assumptions.strategy_volatility.very_aggressive",
            "assumptions.strategy_volatility.aggressive",
            "assumptions.strategy_volatility.moderate",
            "assumptions.strategy_volatility.conservative",
            "assumptions.strategy_volatility.very_conservative",
        ] {
            assert!(
                errors.iter().any(|e| e.field == field),
                "expected an error on {field}"
            );
        }
    }

    #[test]
    fn catches_extreme_inflation_and_returns() {
        let mut plan = seed_plan();
        plan.assumptions.inflation = -1.5;
        plan.assumptions.strategy_returns = plan.assumptions.strategy_returns.map(|_| -2.0);
        let errors = plan.validate();
        assert!(errors.iter().any(|e| e.field == "assumptions.inflation"));
        assert!(errors
            .iter()
            .any(|e| e.field == "assumptions.strategy_returns.aggressive"));
    }

    #[test]
    fn catches_a_dangling_reinvest_destination() {
        let mut plan = seed_plan();
        plan.assumptions.reinvest_into = Some("nonexistent-account".to_string());
        let errors = plan.validate();
        assert!(errors
            .iter()
            .any(|e| e.field == "assumptions.reinvest_into"));
    }

    #[test]
    fn catches_a_non_taxable_reinvest_destination() {
        let mut plan = seed_plan();
        // "alex-401k" is `TraditionalPreTax` — `cost_basis` only means
        // anything on a taxable account.
        plan.assumptions.reinvest_into = Some("alex-401k".to_string());
        let errors = plan.validate();
        assert!(errors
            .iter()
            .any(|e| e.field == "assumptions.reinvest_into"));
    }

    fn phased(stack: Vec<crate::model::StackEntry>) -> crate::model::Plan {
        use crate::model::{DrawdownPhase, DrawdownPolicy, PhaseRule, PhaseStart, StreamBoundary};
        let mut plan = seed_plan();
        plan.assumptions.drawdown = DrawdownPolicy::Phased(vec![DrawdownPhase {
            id: "bridge".to_string(),
            name: "Bridge".to_string(),
            start: PhaseStart::Boundary(StreamBoundary::PlanStart),
            rule: PhaseRule::Stack,
            stack,
        }]);
        plan
    }

    fn entry(source: crate::model::StackSource, floor: f64) -> crate::model::StackEntry {
        crate::model::StackEntry { source, floor }
    }

    #[test]
    fn accepts_an_ordered_drawdown() {
        use crate::model::{AccountKind, StackSource};
        let plan = phased(vec![
            entry(
                StackSource::Account("taxable-brokerage".to_string()),
                20_000.0,
            ),
            entry(StackSource::Kind(AccountKind::Roth), 0.0),
        ]);
        assert!(plan.validate().is_empty(), "{:?}", plan.validate());
    }

    #[test]
    fn accepts_several_phases_and_catches_a_start_naming_a_missing_person() {
        use crate::model::{DrawdownPhase, DrawdownPolicy, PhaseRule, PhaseStart};
        let mut plan = phased(vec![]);
        let DrawdownPolicy::Phased(phases) = &mut plan.assumptions.drawdown else {
            unreachable!()
        };
        phases.push(DrawdownPhase {
            id: "standard".to_string(),
            name: "Standard".to_string(),
            start: PhaseStart::PenaltyFree("jordan".to_string()),
            rule: PhaseRule::Stack,
            stack: vec![],
        });
        assert!(plan.validate().is_empty(), "{:?}", plan.validate());

        let DrawdownPolicy::Phased(phases) = &mut plan.assumptions.drawdown else {
            unreachable!()
        };
        phases[1].start = PhaseStart::PenaltyFree("nobody".to_string());
        assert!(plan
            .validate()
            .iter()
            .any(|e| e.field == "assumptions.drawdown[1].start"));
    }

    #[test]
    fn catches_a_stack_entry_naming_a_missing_account() {
        use crate::model::StackSource;
        let plan = phased(vec![entry(StackSource::Account("gone".to_string()), 0.0)]);
        assert!(plan
            .validate()
            .iter()
            .any(|e| e.field == "assumptions.drawdown[0].stack[0]"));
    }

    #[test]
    fn catches_a_source_listed_twice_and_a_negative_floor() {
        use crate::model::StackSource;
        let id = || StackSource::Account("alex-401k".to_string());
        let errors = phased(vec![entry(id(), 0.0), entry(id(), -1.0)]).validate();
        assert!(errors
            .iter()
            .any(|e| e.field == "assumptions.drawdown[0].stack[1]"));
        assert!(errors
            .iter()
            .any(|e| e.field == "assumptions.drawdown[0].stack[1].floor"));
    }

    #[test]
    fn a_magi_target_has_to_be_zero_or_more() {
        use crate::model::{DrawdownPolicy, PhaseRule};
        let target = |target: f64| {
            let mut plan = phased(vec![]);
            let DrawdownPolicy::Phased(phases) = &mut plan.assumptions.drawdown else {
                unreachable!()
            };
            phases[0].rule = PhaseRule::MagiTarget { target };
            plan.validate()
        };
        let refused = |errors: Vec<super::ValidationError>| {
            errors
                .iter()
                .any(|e| e.field == "assumptions.drawdown[0].rule")
        };
        assert!(!refused(target(80_000.0)));
        // Zero is a real choice: money that adds no MAGI first.
        assert!(!refused(target(0.0)));
        assert!(refused(target(-1.0)));
        assert!(refused(target(f64::NAN)));
    }

    #[test]
    fn catches_a_first_phase_that_does_not_start_at_plan_start() {
        use crate::model::{DrawdownPolicy, PhaseStart};
        let mut plan = phased(vec![]);
        let DrawdownPolicy::Phased(phases) = &mut plan.assumptions.drawdown else {
            unreachable!()
        };
        phases[0].start = PhaseStart::PenaltyFree("alex".to_string());
        assert!(plan
            .validate()
            .iter()
            .any(|e| e.field == "assumptions.drawdown[0].start"));
    }

    #[test]
    fn catches_an_ordered_drawdown_with_no_phases() {
        use crate::model::DrawdownPolicy;
        let mut plan = seed_plan();
        plan.assumptions.drawdown = DrawdownPolicy::Phased(vec![]);
        assert!(plan
            .validate()
            .iter()
            .any(|e| e.field == "assumptions.drawdown"));
    }

    #[test]
    fn accepts_a_taxable_reinvest_destination() {
        let mut plan = seed_plan();
        plan.assumptions.reinvest_into = Some("taxable-brokerage".to_string());
        assert!(plan.validate().is_empty());
    }

    /// The errors on `field`, and a check that there is at least one.
    fn errors_on(plan: &crate::model::Plan, field: &str) -> Vec<String> {
        let errors = plan.validate();
        let on: Vec<String> = errors
            .iter()
            .filter(|e| e.field == field)
            .map(|e| e.message.clone())
            .collect();
        assert!(!on.is_empty(), "no error on {field}: {errors:?}");
        on
    }

    type SetBoundary = fn(&mut crate::model::Plan, super::StreamBoundary);

    /// Every field of a plan that holds a date or a person's event, with a
    /// setter for it. The seed plan stays valid with each set to plan end.
    fn dated_fields() -> (crate::model::Plan, Vec<(String, SetBoundary)>) {
        use crate::model::{
            DrawdownPhase, DrawdownPolicy, PhaseRule, PhaseStart, StreamBoundary, YearMonth,
        };
        let (mut plan, i) = plan_with_one_time(StreamBoundary::Date(YearMonth::new(2040, 6)));
        assert_eq!(plan.accounts[i].id, "taxable-brokerage");
        let DrawdownPolicy::Phased(mut phases) = phased(vec![]).assumptions.drawdown else {
            unreachable!()
        };
        phases.push(DrawdownPhase {
            id: "later".to_string(),
            name: "Later".to_string(),
            start: PhaseStart::Boundary(StreamBoundary::PlanEnd),
            rule: PhaseRule::Stack,
            stack: vec![],
        });
        plan.assumptions.drawdown = DrawdownPolicy::Phased(phases);

        fn brokerage(plan: &mut crate::model::Plan) -> &mut crate::model::Account {
            let i = plan_index_of(plan, "taxable-brokerage");
            &mut plan.accounts[i]
        }
        let fields: Vec<(String, SetBoundary)> = vec![
            ("streams[0].start".to_string(), |p, b| {
                p.streams[0].start = b
            }),
            ("streams[0].end".to_string(), |p, b| p.streams[0].end = b),
            (format!("accounts[{i}].contributions[0].start"), |p, b| {
                brokerage(p).contributions[0].start = b
            }),
            (format!("accounts[{i}].contributions[0].end"), |p, b| {
                brokerage(p).contributions[0].end = b
            }),
            (
                format!("accounts[{i}].one_time_contributions[0].date"),
                |p, b| brokerage(p).one_time_contributions[0].date = b,
            ),
            ("assumptions.sweep_surplus_from".to_string(), |p, b| {
                p.assumptions.sweep_surplus_from = Some(b)
            }),
            ("assumptions.drawdown[1].start".to_string(), |p, b| {
                let DrawdownPolicy::Phased(phases) = &mut p.assumptions.drawdown else {
                    unreachable!()
                };
                phases[1].start = PhaseStart::Boundary(b);
            }),
        ];
        assert_eq!(plan.validate(), vec![]);
        (plan, fields)
    }

    #[test]
    fn every_dated_field_refuses_an_event_of_someone_not_in_the_plan() {
        use crate::model::StreamBoundary;
        let (base, fields) = dated_fields();
        for (field, set) in fields {
            for boundary in [
                StreamBoundary::AtRetirement("ghost".to_string()),
                StreamBoundary::AtDeath("ghost".to_string()),
                StreamBoundary::AtAge("ghost".to_string(), 65),
            ] {
                let mut plan = base.clone();
                set(&mut plan, boundary.clone());
                let errors = errors_on(&plan, &field);
                assert!(
                    errors.iter().any(|m| m.contains("who isn't in the plan")),
                    "{field} {boundary:?}: {errors:?}"
                );
            }
        }
    }

    #[test]
    fn every_dated_field_checks_its_month_year_and_age() {
        use crate::model::{StreamBoundary, YearMonth};
        let (base, fields) = dated_fields();
        for (field, set) in fields {
            for (boundary, expected) in [
                (
                    StreamBoundary::Date(YearMonth {
                        year: 2040,
                        month: 85,
                    }),
                    "has an invalid month (85)",
                ),
                (
                    StreamBoundary::Date(YearMonth {
                        year: 20_400,
                        month: 1,
                    }),
                    "must be between 1900 and 2200 (got 20400)",
                ),
                (
                    StreamBoundary::AtAge("alex".to_string(), 200),
                    "must be an age of 120 or less (got 200)",
                ),
            ] {
                let mut plan = base.clone();
                set(&mut plan, boundary.clone());
                let errors = errors_on(&plan, &field);
                assert!(
                    errors.iter().any(|m| m.contains(expected)),
                    "{field} {boundary:?}: {errors:?}"
                );
            }
        }
    }

    #[test]
    fn checks_the_date_a_social_security_cut_starts() {
        let mut plan = seed_plan();
        plan.assumptions.social_security_reduction = Some(crate::model::SocialSecurityReduction {
            from: super::YearMonth {
                year: 2034,
                month: 13,
            },
            payable_fraction: 0.77,
        });
        let errors = errors_on(&plan, "assumptions.social_security_reduction.from");
        assert!(errors[0].contains("invalid month (13)"), "{errors:?}");
    }

    #[test]
    fn refuses_a_plan_nobody_lives_to_see() {
        let mut plan = seed_plan();
        for person in &mut plan.people {
            person.life_expectancy_age = 20;
        }
        let errors = plan.validate();
        assert_eq!(errors.len(), 1, "{errors:?}");
        // Jordan, born later, is the last of them.
        assert_eq!(errors[0].field, "people[1].life_expectancy_age");
        assert_eq!(
            errors[0].message,
            "Jordan, the last person on this plan, reaches their life expectancy of 20 by the \
             time the plan starts, so there are no years to project. Raise \"Life expectancy \
             (age)\" for Jordan under Inputs → People."
        );
    }

    /// The horizon is exclusive: ending in the month the plan starts leaves no
    /// period at all, and ending a month later leaves one.
    #[test]
    fn needs_one_month_of_someone_alive_after_the_start() {
        let mut plan = seed_plan();
        plan.sim_config.start = plan.end_month();
        errors_on(&plan, "people[1].life_expectancy_age");
        plan.sim_config.start = plan.end_month().add_months(-1);
        assert_eq!(plan.validate(), vec![]);
    }

    /// One death before the start is a widow's plan, which projects.
    #[test]
    fn accepts_a_person_who_died_before_the_plan_starts() {
        let mut plan = seed_plan();
        plan.people[0].life_expectancy_age = 20;
        assert_eq!(plan.validate(), vec![]);
    }

    #[test]
    fn refuses_a_negative_stream_amount() {
        for i in 0..seed_plan().streams.len() {
            let mut plan = seed_plan();
            plan.streams[i].annual_amount = -1.0;
            let errors = errors_on(&plan, &format!("streams[{i}].annual_amount"));
            assert!(
                errors[0].ends_with("can't have a negative amount — enter zero or more."),
                "{errors:?}"
            );
            plan.streams[i].annual_amount = 0.0;
            assert_eq!(plan.validate(), vec![]);
        }
    }

    /// Basis is read on a taxable and a Roth account, and nowhere else.
    #[test]
    fn refuses_a_negative_cost_basis_where_it_is_read() {
        for (id, what) in [
            ("taxable-brokerage", "cost basis"),
            ("jordan-roth", "contributions to date"),
        ] {
            let mut plan = seed_plan();
            let i = plan_index_of(&plan, id);
            plan.accounts[i].cost_basis = Some(-1.0);
            let errors = errors_on(&plan, &format!("accounts[{i}].cost_basis"));
            assert!(errors[0].contains(what), "{errors:?}");
            for fine in [Some(0.0), None] {
                plan.accounts[i].cost_basis = fine;
                assert_eq!(plan.validate(), vec![]);
            }
        }
        let mut plan = seed_plan();
        let i = plan_index_of(&plan, "alex-401k");
        plan.accounts[i].cost_basis = Some(-1.0);
        assert_eq!(plan.validate(), vec![]);
    }

    /// A rate of -100% or less empties the figure it applies to, and below
    /// that a part-year of it is not a number.
    #[test]
    fn refuses_a_rate_of_minus_100_percent_or_less() {
        use crate::model::{
            AllocationRef, ContributionRule, GrowthRule, Plan, StreamBoundary, StreamKind,
            YearMonth,
        };
        type Set = fn(&mut Plan, f64);
        let (base, i) = plan_with_one_time(StreamBoundary::Date(YearMonth::new(2040, 6)));
        let cases: [(String, &str, Set); 5] = [
            (
                format!("accounts[{i}].allocation"),
                "fixed rate is -150% a year",
                |p, rate| {
                    let i = plan_index_of(p, "taxable-brokerage");
                    p.accounts[i].allocation = AllocationRef::FixedRate(rate);
                },
            ),
            (
                "streams[0].growth".to_string(),
                "Set \"Grows with\" to Inflation",
                |p, rate| p.streams[0].growth = GrowthRule::Fixed(rate),
            ),
            (
                "streams[0].growth".to_string(),
                "COLA is -150% a year",
                |p, rate| {
                    p.streams[0].kind = StreamKind::Pension;
                    p.streams[0].direction = super::StreamDirection::Income;
                    p.streams[0].growth = GrowthRule::Fixed(rate);
                },
            ),
            (
                format!("accounts[{i}].contributions[0].rule.growth"),
                "contribution grows by -150% a year",
                |p, rate| {
                    let i = plan_index_of(p, "taxable-brokerage");
                    p.accounts[i].contributions[0].rule = ContributionRule::FlatAmount {
                        amount: 100.0,
                        growth: GrowthRule::Fixed(rate),
                    };
                },
            ),
            (
                format!("accounts[{i}].one_time_contributions[0].growth"),
                "Set \"Amount is in\" to \"Today's dollars\"",
                |p, rate| {
                    let i = plan_index_of(p, "taxable-brokerage");
                    p.accounts[i].one_time_contributions[0].growth = GrowthRule::Fixed(rate);
                },
            ),
        ];
        for (field, words, set) in cases {
            for rate in [-1.0, -1.5] {
                let mut plan = base.clone();
                set(&mut plan, rate);
                let errors = errors_on(&plan, &field);
                assert!(errors[0].contains("above -100%"), "{field}: {errors:?}");
                if rate == -1.5 {
                    assert!(errors[0].contains(words), "{field}: {errors:?}");
                }
            }
            let mut plan = base.clone();
            set(&mut plan, -0.99);
            assert_eq!(plan.validate(), vec![], "{field}");
        }
    }

    #[test]
    fn refuses_a_stream_owned_by_someone_not_in_the_plan() {
        let mut plan = seed_plan();
        plan.streams[0].owner = Some("ghost".to_string());
        let errors = errors_on(&plan, "streams[0].owner");
        assert!(
            errors[0].contains("\"owner\" in the plan file"),
            "{errors:?}"
        );
        plan.streams[0].owner = None;
        assert_eq!(plan.validate(), vec![]);
    }

    /// The seed plan with every optional number filled in.
    fn plan_with_every_number() -> crate::model::Plan {
        use crate::model::*;
        let (mut plan, i) = plan_with_one_time(StreamBoundary::Date(YearMonth::new(2040, 6)));
        let DrawdownPolicy::Phased(mut phases) =
            phased(vec![entry(StackSource::Kind(AccountKind::Roth), 1_000.0)])
                .assumptions
                .drawdown
        else {
            unreachable!()
        };
        phases.push(DrawdownPhase {
            id: "magi".to_string(),
            name: "MAGI".to_string(),
            start: PhaseStart::Boundary(StreamBoundary::AtRetirement("alex".to_string())),
            rule: PhaseRule::MagiTarget { target: 80_000.0 },
            stack: vec![],
        });
        plan.assumptions.drawdown = DrawdownPolicy::Phased(phases);
        plan.assumptions.state_tax.brackets = vec![
            TaxBracket {
                up_to: Some(50_000.0),
                rate: 0.04,
            },
            TaxBracket {
                up_to: None,
                rate: 0.05,
            },
        ];
        plan.assumptions.social_security_reduction = Some(SocialSecurityReduction {
            from: YearMonth::new(2034, 1),
            payable_fraction: 0.77,
        });
        plan.social_security[0].cola_override = Some(0.02);
        plan.streams[0].growth = GrowthRule::Fixed(0.03);
        let owned = plan
            .streams
            .iter()
            .position(|s| s.owner.is_some())
            .expect("seed plan has an owned stream");
        plan.streams[owned].survivor_percentage = Some(0.5);
        plan.accounts[i].allocation = AllocationRef::FixedRate(0.04);
        plan.accounts[i].contributions[0].rule = ContributionRule::FlatAmount {
            amount: 6_000.0,
            growth: GrowthRule::Fixed(0.02),
        };
        let k = plan_index_of(&plan, "alex-401k");
        plan.accounts[k].contributions[0].rule = ContributionRule::PercentOfSalary {
            percent: 0.1,
            step_up: Some(StepUp {
                points_per_year: 0.01,
                cap: 0.15,
            }),
        };
        plan.accounts[k].employer_match = Some(EmployerMatch {
            nonelective_percent: 0.02,
            tiers: vec![MatchTier {
                employee_percent: 0.03,
                match_percent: 1.0,
            }],
            destination: MatchDestination::PreTax,
            deposit_into: None,
        });
        assert_eq!(plan.validate(), vec![]);
        plan
    }

    /// The JSON pointer of every fractional number under `value`.
    fn numbers(value: &serde_json::Value, at: &str, found: &mut Vec<String>) {
        match value {
            serde_json::Value::Number(n) if n.is_f64() => found.push(at.to_string()),
            serde_json::Value::Array(items) => {
                for (i, item) in items.iter().enumerate() {
                    numbers(item, &format!("{at}/{i}"), found);
                }
            }
            serde_json::Value::Object(map) => {
                for (key, item) in map {
                    numbers(item, &format!("{at}/{key}"), found);
                }
            }
            _ => {}
        }
    }

    /// The app sends a plan back to the backend as JSON, which writes NaN and
    /// infinity as `null`. So every number is blanked in turn that way, and
    /// each one has to come back as a message rather than as a plan that
    /// won't read, or one that reads with something else in its place.
    #[test]
    fn every_number_that_is_blank_in_json_is_refused() {
        let plan = serde_json::to_value(plan_with_every_number()).expect("serializes");
        let mut found = Vec::new();
        numbers(&plan, "", &mut found);
        assert!(found.len() > 40, "{found:?}");
        for pointer in found {
            let field = pointer.rsplit('/').next().unwrap_or_default();
            // Here `null` already means "not set".
            if [
                "cost_basis",
                "survivor_percentage",
                "cola_override",
                "up_to",
            ]
            .contains(&field)
            {
                continue;
            }
            let mut blanked = plan.clone();
            *blanked.pointer_mut(&pointer).expect("just found") = serde_json::Value::Null;
            let read: crate::model::Plan = serde_json::from_value(blanked)
                .unwrap_or_else(|e| panic!("{pointer} did not read: {e}"));
            assert!(!read.validate().is_empty(), "{pointer} was accepted");
        }
    }

    #[test]
    fn refuses_nan_and_infinity_wherever_they_are() {
        use crate::model::Plan;
        type Set = fn(&mut Plan, f64);
        let cases: [(&str, &str, Set); 8] = [
            ("streams[0].annual_amount", "Alex salary", |p, v| {
                p.streams[0].annual_amount = v
            }),
            ("assumptions.inflation", "The assumptions", |p, v| {
                p.assumptions.inflation = v
            }),
            (
                "assumptions.strategy_returns.moderate",
                "The assumptions",
                |p, v| p.assumptions.strategy_returns.moderate = v,
            ),
            (
                "assumptions.state_tax.standard_deduction",
                "The assumptions",
                |p, v| p.assumptions.state_tax.standard_deduction = v,
            ),
            (
                "social_security[0].benefit_at_fra",
                "Alex's Social Security",
                |p, v| p.social_security[0].benefit_at_fra = v,
            ),
            ("accounts[0].balance", "Taxable Brokerage", |p, v| {
                p.accounts[0].balance = v
            }),
            ("accounts[0].cost_basis", "Taxable Brokerage", |p, v| {
                p.accounts[0].cost_basis = Some(v)
            }),
            ("streams[0].survivor_percentage", "Alex salary", |p, v| {
                p.streams[0].survivor_percentage = Some(v)
            }),
        ];
        for (field, who, set) in cases {
            for value in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
                let mut plan = seed_plan();
                set(&mut plan, value);
                let errors = plan.validate();
                assert!(
                    errors.iter().any(|e| e.field.starts_with(field)),
                    "{field} = {value}: {errors:?}"
                );
            }
            let mut plan = seed_plan();
            set(&mut plan, f64::INFINITY);
            let errors = plan.validate();
            assert!(
                errors.iter().any(|e| e.message.contains(who)),
                "{field}: {errors:?}"
            );
        }
    }

    #[test]
    fn says_which_number_in_a_list_is_not_one() {
        let mut plan = plan_with_every_number();
        let k = plan_index_of(&plan, "alex-401k");
        plan.accounts[k].employer_match.as_mut().unwrap().tiers[0].match_percent = f64::INFINITY;
        let name = plan.accounts[k].name.clone();
        assert_eq!(
            errors_on(
                &plan,
                &format!("accounts[{k}].employer_match.tiers[0].match_percent")
            ),
            vec![format!(
                "\"{name}\": \"employer_match.tiers[0].match_percent\" isn't a usable number. \
                 Enter it again, or correct it in the plan file."
            )]
        );
    }

    /// How a hand-edited file says it, and an emptied value with it.
    /// The screen shows a fixed growth rate as "None" and has no field for
    /// the figure, so there is nothing to enter again.
    #[test]
    fn says_how_to_replace_a_growth_rate_that_is_not_a_number() {
        use crate::model::{ContributionRule, GrowthRule, StreamBoundary, StreamKind, YearMonth};
        let (mut plan, i) = plan_with_one_time(StreamBoundary::Date(YearMonth::new(2040, 6)));
        let blank = GrowthRule::Fixed(f64::NAN);
        plan.streams[0].growth = blank;
        plan.accounts[i].one_time_contributions[0].growth = blank;
        let j = plan.accounts[i].contributions.len();
        plan.accounts[i]
            .contributions
            .push(crate::model::Contribution {
                id: "flat".to_string(),
                name: String::new(),
                rule: ContributionRule::FlatAmount {
                    amount: f64::NAN,
                    growth: blank,
                },
                start: StreamBoundary::PlanStart,
                end: StreamBoundary::PlanEnd,
            });
        let stream = errors_on(&plan, "streams[0].growth");
        assert!(stream[0].ends_with(
            "isn't a usable number. Set \"Grows with\" to Inflation, or correct \"growth\" in the \
             plan file."
        ));
        let one_time = errors_on(
            &plan,
            &format!("accounts[{i}].one_time_contributions[0].growth"),
        );
        assert!(one_time[0].contains("Set \"Amount is in\" to \"Today's dollars\""));
        let rate = errors_on(
            &plan,
            &format!("accounts[{i}].contributions[{j}].rule.growth"),
        );
        assert!(rate[0].contains("Set \"Grows with\" to Inflation"));
        // The amount beside it is still reported.
        errors_on(
            &plan,
            &format!("accounts[{i}].contributions[{j}].rule.amount"),
        );

        plan.streams[0].kind = StreamKind::Pension;
        plan.streams[0].direction = super::StreamDirection::Income;
        let pension = errors_on(&plan, "streams[0].growth");
        assert!(pension[0].contains("COLA isn't a usable number. Enter it again"));
    }

    #[test]
    fn a_plan_file_with_nan_inf_or_no_number_still_reads() {
        let yaml = serde_yaml_ng::to_string(&seed_plan()).expect("seed plan writes");
        let inflation = format!("inflation: {}", seed_plan().assumptions.inflation);
        assert!(yaml.contains(&inflation), "{yaml}");
        for written in [".nan", ".inf", "-.inf", ""] {
            let edited = yaml.replace(&inflation, &format!("inflation: {written}"));
            let plan: crate::model::Plan = serde_yaml_ng::from_str(&edited)
                .unwrap_or_else(|e| panic!("{written:?} did not read: {e}"));
            errors_on(&plan, "assumptions.inflation");
        }
    }
}
