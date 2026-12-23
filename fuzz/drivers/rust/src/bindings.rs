use crate::{encode, wire};
use kanonak_codec::{
    Decimal, Integer, IntegerDatatype, Long, NegativeInteger, NonNegativeInteger, NonPositiveInteger, PositiveInteger, UnsignedLong, XsdInteger,
};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value as Json};

#[derive(Serialize, Deserialize)]
struct Amount {
    value: Decimal,
}

#[derive(Serialize, Deserialize)]
struct Holder<T> {
    v: T,
}

trait Canonical {
    fn canonical(&self) -> Json;
}

macro_rules! canonical_by_display {
    ($($t:ty),*) => {$(impl Canonical for $t { fn canonical(&self) -> Json { json!(self.to_string()) } })*};
}
canonical_by_display!(Long, UnsignedLong, Decimal, i32, i16, i8, u32, u16, u8);

impl<D: IntegerDatatype> Canonical for Integer<D> {
    fn canonical(&self) -> Json { json!(self.as_str()) }
}
impl<T: Canonical> Canonical for Vec<T> {
    fn canonical(&self) -> Json { self.iter().map(T::canonical).collect() }
}
impl Canonical for Amount {
    fn canonical(&self) -> Json { json!({ "value": self.value.as_str() }) }
}

fn bound_as<T: Canonical + Serialize + DeserializeOwned>(text: &str) -> Option<String> {
    let held: Holder<T> = serde_json::from_str(&format!("{{\"v\":{text}}}")).ok()?;
    let written: Json = serde_json::from_str(&serde_json::to_string(&held).unwrap()).unwrap();
    Some(encode(&format!("{} {}", wire(&held.v.canonical()), wire(&written["v"]))))
}

/// A field's JSON read as its type, then its canonical text and the JSON it's written as; or `None` where it's refused.
pub fn bound(field: &str, text: &str) -> Option<String> {
    match field {
        "integer" => bound_as::<Integer<XsdInteger>>(text),
        "nonNegativeInteger" => bound_as::<Integer<NonNegativeInteger>>(text),
        "positiveInteger" => bound_as::<Integer<PositiveInteger>>(text),
        "nonPositiveInteger" => bound_as::<Integer<NonPositiveInteger>>(text),
        "negativeInteger" => bound_as::<Integer<NegativeInteger>>(text),
        "long" => bound_as::<Long>(text),
        "unsignedLong" => bound_as::<UnsignedLong>(text),
        "decimal" => bound_as::<Decimal>(text),
        "int" => bound_as::<i32>(text),
        "short" => bound_as::<i16>(text),
        "byte" => bound_as::<i8>(text),
        "unsignedInt" => bound_as::<u32>(text),
        "unsignedShort" => bound_as::<u16>(text),
        "unsignedByte" => bound_as::<u8>(text),
        "counts" => bound_as::<Vec<Integer<XsdInteger>>>(text),
        "amount" => bound_as::<Amount>(text),
        _ => panic!("no field is named {field}"),
    }
}
