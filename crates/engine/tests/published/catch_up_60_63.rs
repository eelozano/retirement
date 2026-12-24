//! The higher catch-up for those who turn 60, 61, 62 or 63 during the year,
//! and how it is adjusted (#303).
//!
//! - IRC 414(v)(2)(B)(i) and (E)(i): for them the catch-up is the greater of
//!   $10,000 or 150% of the age-50 amount for 2024, which was $7,500:
//!   $11,250, not itself a multiple of $500.
//! - IRC 414(v)(2)(C)(i): after 2025 it is adjusted as under 415(d), from the
//!   calendar quarter beginning July 1, 2024, and "any increase under this
//!   subparagraph which is not a multiple of $500 shall be rounded to the
//!   next lower multiple of $500". The increase is rounded, so the amount is
//!   $11,250 plus a multiple of $500.
//! - IRS Notice 2025-67: for 2026 it "remains $11,250"; the §402(g)(1) and
//!   §457(e)(15) deferral limits are $24,500, and the §415(c)(1)(A) limit is
//!   $72,000.
//! - IRC 414(v)(3)(A): a catch-up contribution is outside the 415(c) limit.
//!
//! The statute and the Notice were read on 2026-12-24.

use engine::model::{PlanType, PriceLevel, TaxFigures};

use crate::assert_cents;

/// The plans 414(v)(2)(E)(i) covers, as the app has them: 401(k), 403(b) and
/// TSP, and governmental 457(b). SIMPLE plans have their own amount under
/// (E)(ii).
const PLANS: [PlanType; 2] = [PlanType::EmployerPlan, PlanType::Plan457b];

fn limit(plan_type: PlanType, age: i32, year: i32, inflation: f64) -> f64 {
    TaxFigures::tax_year_2026()
        .annual_limit(plan_type, age, year, &PriceLevel::Constant(inflation))
        .expect("a capped plan type")
}

/// $24,500 + $11,250 = $35,750 from 60 through 63. The ages either side get
/// the $8,000 catch-up: $32,500. In the figures' own year the plan's
/// inflation changes nothing.
#[test]
fn the_2026_limit_at_60_to_63_is_35_750() {
    for plan_type in PLANS {
        for inflation in [0.0, 0.03] {
            for age in 60..=63 {
                assert_cents(
                    limit(plan_type, age, 2026, inflation),
                    35_750.0,
                    &format!("{plan_type:?} at {age}, {inflation} inflation"),
                );
            }
            for age in [59, 64] {
                assert_cents(
                    limit(plan_type, age, 2026, inflation),
                    32_500.0,
                    &format!("{plan_type:?} at {age}, {inflation} inflation"),
                );
            }
        }
    }
}

/// With prices rising 3% a year from 2026:
///
/// 2027: the catch-up has risen 11,250 x 3% = $337.50, under $500, so it
/// stays $11,250. The deferral limit has risen $735 and takes $500 of it:
/// $25,000. Together $36,250.
///
/// 2028, the first step: 11,250 x (1.03 x 1.03 - 1) = $685.13 rounds down to
/// $500, so $11,750. The deferral limit has risen $1,492.05: $25,500.
/// Together $37,250.
#[test]
fn the_catch_up_first_steps_up_by_500_from_11_250() {
    for plan_type in PLANS {
        for (year, expected) in [(2027, 36_250.0), (2028, 37_250.0)] {
            assert_cents(
                limit(plan_type, 61, year, 0.03),
                expected,
                &format!("{plan_type:?} in {year}"),
            );
        }
    }
}

/// $72,000 of annual additions with the $11,250 catch-up outside it.
#[test]
fn the_2026_combined_limit_at_60_to_63_is_83_250() {
    for age in 60..=63 {
        assert_cents(
            TaxFigures::tax_year_2026().annual_additions_limit(
                age,
                2026,
                &PriceLevel::Constant(0.03),
            ),
            83_250.0,
            &format!("at {age}"),
        );
    }
}
