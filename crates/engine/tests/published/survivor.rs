//! What a widow or widower draws on the record of the person who died.
//!
//! - 20 CFR 404.410, the example of Ms. Bogle, and POMS RS 00615.301 (TN 43,
//!   12-23): the reduction for starting early, 28.5% at 60 and spread evenly
//!   over the months from 60 to the survivor's full retirement age.
//! - 20 CFR 404.338(c) and POMS RS 00615.320 (TN 62, 12-23): the limit when
//!   the person who died had claimed early, which applies to the benefit
//!   *after* the reduction for age.
//! - 20 CFR 404.313(e)(1) and POMS RS 00615.706: delayed retirement credits,
//!   including those earned in the year of death, pass to the survivor.
//!
//! SSA rounds the monthly reduction up to the next dime; the engine works in
//! annual figures and rounds nothing, so the expected reductions are the
//! publications' own before that rounding.

use engine::model::{widow_benefit, Person, SocialSecurityBenefit, YearMonth};

use crate::assert_cents;

fn person(id: &str, birth: (i32, u8)) -> Person {
    Person {
        id: id.to_string(),
        name: id.to_string(),
        birth: YearMonth::new(birth.0, birth.1),
        retirement: YearMonth::new(2025, 1),
        life_expectancy_age: 90,
    }
}

/// What a survivor born `survivor` is paid from the month `entitled` on the
/// record of `insured`, whose PIA is `pia` and who planned to claim at
/// `claiming_age` and died in `death`.
fn paid(
    insured: (i32, u8),
    pia: f64,
    claiming_age: u8,
    death: (i32, u8),
    survivor: (i32, u8),
    entitled: (i32, u8),
) -> f64 {
    let record = SocialSecurityBenefit {
        id: "record".to_string(),
        owner: "insured".to_string(),
        benefit_at_fra: pia,
        full_retirement_age: None,
        claiming_age,
        cola_override: None,
    };
    widow_benefit(
        &[&record],
        &person("insured", insured),
        YearMonth::new(death.0, death.1),
        &person("survivor", survivor),
        YearMonth::new(entitled.0, entitled.1),
    )
    .iter()
    .sum()
}

/// Both published examples, on a record that leaves exactly its PIA (the
/// insured person dies at 55, before claiming).
///
/// POMS RS 00615.301: born June 1940, full retirement age 65 and 2 months,
/// starting July 2002, 37 of 62 months early on $987.60:
///   987.60 x 37 x .285 / 62 = $167.97
/// 404.410, Ms. Bogle: full retirement age 65 and 4 months (born 1941),
/// starting at 64, 16 of 64 months early on $785.70:
///   785.70 x 16 x .285 / 64 = $55.98
#[test]
fn early_reduction_matches_the_published_examples() {
    let cases = [
        ((1940, 6), (2002, 7), 987.60, 167.97),
        ((1941, 6), (2005, 6), 785.70, 55.98),
    ];
    for (survivor, entitled, unreduced, reduction) in cases {
        let paid = paid((1945, 1), unreduced, 67, (2000, 1), survivor, entitled);
        assert_cents(unreduced - paid, reduction, &format!("born {survivor:?}"));
    }
}

/// POMS RS 00615.301 B.1: whatever the survivor's full retirement age, the
/// reduction at 60 is 28.5%: $30,000 x 71.5% = $21,450.
#[test]
fn the_reduction_at_60_is_28_5_percent() {
    for birth_year in [1940, 1950, 1962] {
        let paid = paid(
            (1945, 1),
            30_000.0,
            67,
            (2000, 1),
            (birth_year, 3),
            (birth_year + 60, 3),
        );
        assert_cents(paid, 21_450.0, &format!("born {birth_year}"));
    }
}

/// POMS RS 00615.320 A.3: the limit applies when the benefit "after
/// adjustment for ... reduction for age is more than BOTH 82 1/2 percent of
/// the NH's death PIA and the RIB" the person would be receiving.
///
/// The insured person was born in March 1962 (full retirement age 67), has a
/// PIA of $30,000, claimed early and died in March 2030. The survivor was born
/// in March 1970 (full retirement age 67, 84 months after 60). 82.5% of the
/// PIA is $24,750.
///
/// Claimed at 62, receiving 70% = $21,000, so the limit is $24,750:
/// - at 60: 30,000 x .715 = 21,450, under the limit -> $21,450
/// - at 64: 36 months early, 30,000 - 30,000 x .285 x 36/84 = 26,335.71,
///   over it -> $24,750
/// - at 67: 30,000 -> $24,750
///
/// Claimed at 65, receiving 13/15 = $26,000, so the limit is $26,000:
/// - at 62: 60 months early, 30,000 - 30,000 x .285 x 60/84 = 23,892.86,
///   under it -> $23,892.86
/// - at 66: 12 months early, 30,000 - 30,000 x .285 x 12/84 = 28,778.57,
///   over it -> $26,000
///
/// Limiting first and reducing after would pay less wherever the survivor is
/// early: at 60, 24,750 x .715 = 17,696.25 rather than 21,450.
#[test]
fn the_82_5_percent_limit_applies_after_the_age_reduction() {
    let cases = [
        (62, 2030, 21_450.0),
        (62, 2034, 24_750.0),
        (62, 2037, 24_750.0),
        (65, 2032, 23_892.86),
        (65, 2036, 26_000.0),
    ];
    for (claiming_age, year, expected) in cases {
        let paid = paid(
            (1962, 3),
            30_000.0,
            claiming_age,
            (2030, 3),
            (1970, 3),
            (year, 3),
        );
        assert_cents(
            paid,
            expected,
            &format!("claimed at {claiming_age}, survivor in {year}"),
        );
    }
}

/// 404.313(e)(1). Born March 1962, full retirement age 67, PIA $30,000; 2/3
/// of 1% a month (404.313(b)). The survivor's full retirement age is 67.
///
/// - claimed at 70 (March 2032), died March 2034: 36 credits, 124% =
///   $37,200; a survivor born March 1974 takes it at 60, x .715 = $26,598,
///   or at 67 in full
/// - planned to claim at 70 but died at 68 (March 2030), never having
///   claimed: 12 credits, up to but not including the month of death, 108% =
///   $32,400; a survivor born March 1970 takes it at 60, x .715 = $23,166,
///   or at 67 in full
/// - the same, but died at 69½ (September 2031): 30 credits, 120% =
///   $36,000, to that survivor at 67
#[test]
fn delayed_credits_pass_to_the_survivor() {
    let cases = [
        ((2034, 3), 1974, 2034, 26_598.0),
        ((2034, 3), 1974, 2041, 37_200.0),
        ((2030, 3), 1970, 2030, 23_166.0),
        ((2030, 3), 1970, 2037, 32_400.0),
        ((2031, 9), 1970, 2037, 36_000.0),
    ];
    for (death, born, year, expected) in cases {
        let paid = paid((1962, 3), 30_000.0, 70, death, (born, 3), (year, 3));
        assert_cents(paid, expected, &format!("died {death:?}, paid in {year}"));
    }
}
