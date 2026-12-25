//! What changes for a household after the first death (#34).
//!
//! Everything here is expressed as `CashFlowStream`s the main loop already
//! knows how to run, so the survivor transition adds no branch to the
//! simulation loop itself. The two exceptions are the expense step-down (a
//! per-period factor on household spending, in `sim::planning`) and the
//! filing-status change (a `TaxModel` — see `strategies::SurvivorTax`).
//!
//! Mortality is deterministic here (`Person::life_expectancy_age`), so the
//! transition month is known before the loop starts.

use crate::model::{
    widow_benefit, CashFlowStream, GrowthRule, Person, Plan, SocialSecurityBenefit, StreamBoundary,
    StreamDirection, StreamKind, YearMonth, WIDOW_BENEFIT_EARLIEST_AGE,
};

use super::{resolve_boundary, SimWarning};

/// Materializes `plan.social_security` into Income streams, applying the
/// survivor rule at the first death: the household stops drawing two
/// benefits, and the survivor draws the larger of their own and a
/// widow(er)'s benefit on the decedent's record — SSA's figure, not the
/// decedent's own check (`model::widow_benefit`, #171).
///
/// A person's entries are parts of **one earnings record**, so they add up on
/// both sides of that comparison (#225). The engine cannot tell a record
/// typed in two halves from a spousal top-up typed beside a person's own
/// benefit, and it need not: a top-up brings a person to at most half their
/// spouse's PIA, and the other side of the comparison is always worth more
/// than that, so the side a top-up is on loses whether or not it is counted.
///
/// The comparison holds at every claim, not once at the death. An entry the
/// survivor has yet to claim joins their side in its own month, and from
/// the first month their claimed entries together exceed the widow(er)'s
/// benefit they draw those instead. Their side only grows and the other is
/// fixed, so there is at most one such switch.
///
/// The simplifications, stated plainly because they are user-visible:
///
/// - The sides are compared in today's dollars. That is the same ranking as
///   in the month itself whenever every entry shares a COLA, which they do
///   unless one carries a `cola_override`. With different rates each entry
///   still grows at its own, but the sides do not trade places for it.
/// - A survivor who has their own benefit on the plan steps up no earlier
///   than their own claiming month, or the first of them if they have
///   several. SSA lets the survivor benefit be taken separately, as early
///   as 60 — the classic "take the survivor benefit now, delay your own to
///   70" move — but an entry's claiming age is all the plan says about when
///   they file, and the survivor benefit is reduced for the month it does
///   start.
/// - A survivor with *no* benefit of their own draws the widow(er)'s
///   benefit from the death, or from 60 if they are younger. Benefits
///   before 60 for a disability or a child in care are not modelled: the
///   plan records neither.
/// - A household that leaves *more than one* survivor is left alone
///   entirely: everyone keeps their own benefit to their own death. A
///   survivor benefit goes to a spouse, and this model has no relationships
///   in it — with two people left there is no way to tell which of them the
///   benefit transfers to, and handing it to each is worse than not
///   modelling it.
pub(super) fn social_security_streams(
    plan: &Plan,
    warnings: &mut Vec<SimWarning>,
) -> Vec<CashFlowStream> {
    let cola = plan.assumptions.social_security_cola;

    let mut resolved: Vec<(&SocialSecurityBenefit, &Person)> = Vec::new();
    for ss in &plan.social_security {
        match plan.person(&ss.owner) {
            Some(person) => resolved.push((ss, person)),
            None => warnings.push(SimWarning::UnknownPersonRef {
                stream: ss.id.clone(),
            }),
        }
    }

    let survivor = plan.first_death().and_then(|(death, decedent)| {
        match plan.survivors_after(death).count() {
            1 => Some((death, decedent, plan.survivors_after(death).next()?)),
            _ => None,
        }
    });
    let Some((death, decedent, survivor)) = survivor else {
        return resolved
            .iter()
            .map(|(ss, person)| ss.to_stream(person, cola))
            .collect();
    };

    let mut streams: Vec<CashFlowStream> = Vec::new();
    for (ss, person) in &resolved {
        let mut stream = ss.to_stream(person, cola);
        // A survivor's own benefit runs only to the first death; from there
        // the household draws a single benefit, materialized below.
        if person.id != decedent.id {
            stream.end = StreamBoundary::Date(death);
        }
        streams.push(stream);
    }

    // The survivor draws the larger of their own benefit and a widow(er)'s
    // benefit on the decedent's record, computed by SSA's rules
    // (`widow_benefit`) for the month it starts.
    let entries_of = |person: &Person| -> Vec<&SocialSecurityBenefit> {
        resolved
            .iter()
            .filter(|(_, p)| p.id == person.id)
            .map(|(ss, _)| *ss)
            .collect()
    };
    let own = entries_of(survivor);
    let record = entries_of(decedent);
    let last = survivor.month_at_age(survivor.life_expectancy_age);
    // When each of the survivor's own entries pays, from the death on.
    let claim = |ss: &SocialSecurityBenefit| survivor.month_at_age(ss.claiming_age).max(death);
    let start = own
        .iter()
        .map(|ss| claim(ss))
        .min()
        .unwrap_or_else(|| survivor.month_at_age(WIDOW_BENEFIT_EARLIEST_AGE).max(death));

    let widow = widow_benefit(&record, decedent, death, survivor, start);
    let widow_total: f64 = widow.iter().sum();
    let own_total_in = |month: YearMonth| -> f64 {
        own.iter()
            .filter(|ss| claim(ss) <= month)
            .map(|ss| ss.annual_benefit(survivor))
            .sum()
    };
    // The month their own entries become the larger side, if they ever do.
    let switch = own
        .iter()
        .map(|ss| claim(ss))
        .filter(|month| record.is_empty() || own_total_in(*month) > widow_total)
        .min();

    // Each entry of the side being drawn, as (start, end, amount, COLA).
    // Entries alike in all but amount are one stream, so a benefit typed in
    // two halves runs as the single one it is.
    let mut parts: Vec<(YearMonth, YearMonth, f64, f64)> = Vec::new();
    let mut draw = |ss: &SocialSecurityBenefit, amount: f64, from: YearMonth, to: YearMonth| {
        let rate = ss.cola_override.unwrap_or(cola);
        match parts
            .iter_mut()
            .find(|(s, e, _, r)| (*s, *e, *r) == (from, to, rate))
        {
            Some(part) => part.2 += amount,
            None => parts.push((from, to, amount, rate)),
        }
    };
    if switch != Some(start) {
        let end = switch.map_or(last, |month| month.min(last));
        for (ss, amount) in record.iter().zip(widow) {
            draw(ss, amount, start, end);
        }
    }
    if let Some(switch) = switch {
        for ss in &own {
            draw(ss, ss.annual_benefit(survivor), claim(ss).max(switch), last);
        }
    }
    for (n, (from, to, amount, rate)) in parts.into_iter().enumerate() {
        streams.push(CashFlowStream {
            id: match n {
                0 => format!("ss-survivor-{}", survivor.id),
                n => format!("ss-survivor-{}-{}", survivor.id, n + 1),
            },
            name: format!("{}'s survivor Social Security", survivor.name),
            owner: Some(survivor.id.clone()),
            direction: StreamDirection::Income,
            annual_amount: amount,
            start: StreamBoundary::Date(from),
            end: StreamBoundary::Date(to),
            growth: GrowthRule::Fixed(rate),
            survivor_percentage: None,
            kind: StreamKind::General,
        });
    }
    streams
}

/// The reduced continuations of every stream carrying a
/// `survivor_percentage` — a pension's or annuity's survivor annuity — each
/// paired with the plan stream it continues, whose start a pension's COLA
/// is still counted from after the death (`StreamKind::Pension`).
///
/// Each one starts at its owner's death, or at the stream's own start if
/// that is later: nothing that had not begun, spending as much as a
/// pension, is brought forward by a death (#235). A plan may pay a pension
/// from an earlier retirement age than the start typed, which the plan does
/// not record. It runs to the end of the plan, which is the last survivor's
/// death: a continuation whose owner is the last to die is a zero-length
/// window and contributes nothing, with no special case needed. The owner's
/// own portion is stopped at the death by `simulate` clamping the base
/// stream's end, so the two never overlap.
///
/// The continuation is household income (`owner: None`) rather than the
/// decedent's: it is paid to whoever is left, and tagging it with a dead
/// person would feed their salary tally, which drives percent-of-salary
/// contributions.
pub(super) fn stream_continuations(plan: &Plan) -> Vec<(CashFlowStream, &CashFlowStream)> {
    plan.streams
        .iter()
        .filter_map(|stream| {
            let percentage = stream.survivor_percentage?;
            let owner = plan.person(stream.owner.as_ref()?)?;
            let death = owner.death_month();
            let (start, end) = (plan.sim_config.start, plan.end_month());
            // An unresolvable start (a deleted person) falls back to the
            // death; the base stream already warns.
            let begins = resolve_boundary(plan, &stream.start, start, end)
                .map_or(death, |own_start| own_start.max(death));
            let continuation = CashFlowStream {
                id: format!("survivor-{}", stream.id),
                name: format!("{} (survivor share)", stream.name),
                owner: None,
                direction: stream.direction,
                annual_amount: stream.annual_amount * percentage,
                start: StreamBoundary::Date(begins),
                end: StreamBoundary::PlanEnd,
                growth: stream.growth,
                survivor_percentage: None,
                kind: stream.kind,
            };
            Some((continuation, stream))
        })
        .collect()
}

/// The month a stream owned by `owner` stops paying its full amount when it
/// carries a survivor percentage: the owner's death, whatever its own end
/// boundary says. `None` for streams that are not in that case, which is
/// most of them.
pub(super) fn full_amount_ends_at(plan: &Plan, stream: &CashFlowStream) -> Option<YearMonth> {
    stream.survivor_percentage?;
    let owner = plan.person(stream.owner.as_ref()?)?;
    Some(owner.death_month())
}
