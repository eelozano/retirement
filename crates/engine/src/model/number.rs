//! Reading the numbers in a plan.
//!
//! JSON has no way to write NaN or infinity. A `.nan` typed into a plan file
//! by hand reaches the frontend, and comes back from it, as `null`. Reading
//! `null` as NaN keeps it a number, so a command still receives the plan and
//! `Plan::validate` can say which figure is wrong. Read any other way, the
//! command fails on its arguments and says only that a `null` was unexpected.
//!
//! Every number a plan requires is read through here. A field where `null`
//! already means "not set" (a cost basis, a survivor share, a COLA override,
//! the top bracket's ceiling) cannot be, and is not.
//!
//! Used as `#[serde(with = "...")]`. ts-rs cannot parse `deserialize_with`
//! and warns on every build; `with` it can, given `#[ts(as = "f64")]` beside
//! it on a type that exports a binding.

use serde::{Deserialize, Deserializer, Serialize, Serializer};

pub(super) fn read<'de, D: Deserializer<'de>>(deserializer: D) -> Result<f64, D::Error> {
    Ok(Option::<f64>::deserialize(deserializer)?.unwrap_or(f64::NAN))
}

/// `serde(with)` asks for both halves; writing is the ordinary way.
pub(super) fn write<T: Serialize, S: Serializer>(
    value: &T,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    value.serialize(serializer)
}

/// A figure every plan carries.
pub(super) mod or_nan {
    pub(in crate::model) use super::{read as deserialize, write as serialize};
}

/// A figure a plan file may leave out altogether, which is `None` through
/// `#[serde(default)]` and takes its shipped value. One that is written as
/// `null` was meant to be there. Only the wire types that are read, and
/// never written, have one.
pub(super) mod present_or_nan {
    use serde::Deserializer;

    pub(in crate::model) fn deserialize<'de, D: Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Option<f64>, D::Error> {
        super::read(deserializer).map(Some)
    }
}
