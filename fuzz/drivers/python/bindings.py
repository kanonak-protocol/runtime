import json
from decimal import Decimal
from typing import List

from kanonak_codec import pydantic as fields
from pydantic import BaseModel, ValidationError, create_model


class Amount(BaseModel):
    value: fields.Decimal


TYPES = {
    "integer": fields.Integer,
    "nonNegativeInteger": fields.NonNegativeInteger,
    "positiveInteger": fields.PositiveInteger,
    "nonPositiveInteger": fields.NonPositiveInteger,
    "negativeInteger": fields.NegativeInteger,
    "long": fields.Long,
    "unsignedLong": fields.UnsignedLong,
    "decimal": fields.Decimal,
    "int": fields.Int,
    "short": fields.Short,
    "byte": fields.Byte,
    "unsignedInt": fields.UnsignedInt,
    "unsignedShort": fields.UnsignedShort,
    "unsignedByte": fields.UnsignedByte,
    "counts": List[fields.Integer],
    "amount": Amount,
}
HOLDERS = {name: create_model(name, v=(held, ...)) for name, held in TYPES.items()}


def canonical(value):
    if isinstance(value, Amount):
        return {"value": canonical(value.value)}
    if isinstance(value, list):
        return [canonical(item) for item in value]
    return format(value, "f") if isinstance(value, Decimal) else str(value)


def bound(field, text):
    """A field's JSON read as its type, then its canonical text and the JSON it's written as; or None where it's refused."""
    try:
        holder = HOLDERS[field].model_validate_json(f'{{"v":{text}}}')
    except ValidationError:
        return None
    return canonical(holder.v), json.loads(holder.model_dump_json())["v"]
