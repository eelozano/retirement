//! The age required minimum distributions start, by birth year.
//!
//! - IRC 401(a)(9)(C)(v) (26 U.S.C. 401): 73 for someone who attains age 72
//!   after 31 December 2022 and age 73 before 1 January 2033; 75 for someone
//!   who attains age 74 after 31 December 2032.
//! - IRS Publication 590-B (2025), "Required beginning date": 72 for someone
//!   who reached 70½ after 2019 but had not reached 72 before 2023.
//! - REG-103529-23, 89 FR 58644 (19 July 2024), proposed Treas. Reg.
//!   1.401(a)(9)-2(b)(2)(v): the statute's two clauses both reach someone
//!   born in 1959, and the age for them is 73.

use engine::presets::rmd_age;

/// - born 1950: 72 in 2022, before the 2023 change -> 72
/// - born 1951: 72 in 2023 and 73 in 2024 -> 73
/// - born 1959: 73 in 2032, and 74 in 2033 -> 73 (the proposed regulation)
/// - born 1960: 73 in 2033, so the first clause misses; 74 in 2034 -> 75
#[test]
fn distributions_start_at_the_age_for_the_birth_year() {
    for (birth_year, age) in [(1950, 72), (1951, 73), (1959, 73), (1960, 75)] {
        assert_eq!(rmd_age(birth_year), age, "born {birth_year}");
    }
}
