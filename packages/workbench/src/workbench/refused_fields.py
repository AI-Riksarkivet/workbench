"""What a refusal of a request's fields says, in words: which field, and what it may hold.

Pydantic names a field by its place in the request (`body.ontology.classes.0.name`) and says what is wrong with it for a
programmer ("Value should have at most 128 items after validation, not 300"). A person reads the problem's ``detail``,
so it says the same as "Name of class 1 takes at most 128 characters"; the places and Pydantic's own words stay in the
problem's ``errors``. Only the words are made here: nothing is logged, since a refusal can carry what a person typed.
"""

from __future__ import annotations

import re
from collections.abc import Mapping, Sequence
from itertools import pairwise
from typing import Any, Final


#: How many fields one refusal names; the rest are counted (``errors`` lists them all).
NAMED: Final = 3

#: Where in a request a field was, which FastAPI puts first.
_PARTS: Final = frozenset({"body", "query", "path", "header", "cookie"})
#: A field's own name, as opposed to what Pydantic adds of its own to a place (`function-after[...]`, a union's branch).
_FIELD: Final = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")


def refused_in_words(errors: Sequence[Mapping[str, Any]]) -> str:
    """The refusals of `RequestValidationError.errors()` as one line, the first `NAMED` fields by name."""
    said = list(dict.fromkeys(_said(error) for error in errors))
    more = len(said) - NAMED
    return "; ".join([*said[:NAMED], *([f"and {more} more"] if more > 0 else [])])


def _one_of(plural: str) -> str:
    """What one of a list's entries is called, from the list's own name: `classes` holds a class, `keys` a key."""
    return plural.removesuffix("es") if plural.endswith("sses") else plural.removesuffix("s")


def _named(loc: Sequence[int | str]) -> str:
    """The field at ``loc``: its name, then the numbered entries it is in, the innermost first. An object that only
    groups fields is left out, since what it is called says nothing a person sees."""
    places = [place for place in loc[1 if loc and loc[0] in _PARTS else 0 :] if isinstance(place, int) or _FIELD.fullmatch(place)]
    numbered = [f"{_one_of(name)} {index + 1}" for name, index in pairwise(places) if isinstance(name, str) and isinstance(index, int)]
    own = [places[-1]] if places and isinstance(places[-1], str) else []
    words = " of ".join([*own, *reversed(numbered)]).replace("_", " ")
    return words[:1].upper() + words[1:]


def _said(error: Mapping[str, Any]) -> str:
    field = _named(error["loc"])
    ctx = error.get("ctx") or {}
    match error["type"]:
        case "missing":
            what = "is missing"
        case "extra_forbidden":
            what = "is not something this takes"
        case "string_too_short" | "too_short" if ctx["min_length"] == 1:
            what = "cannot be empty"
        case "string_too_long" | "string_too_short" | "too_long" | "too_short" as kind:
            bound = f"at most {ctx['max_length']:,}" if kind.endswith("long") else f"at least {ctx['min_length']:,}"
            # A length checked after another check of a text (`Annotated[Text, Field(max_length=...)]`) is refused as a
            # list's is, so what was sent says which of the two it counts.
            if not isinstance(error.get("input"), str):
                return f"{field}: {bound} entries"
            what = f"takes {bound} characters"
        case "value_error":
            reason = str(error["msg"]).removeprefix("Value error, ")
            return f"{field}: {reason}" if field else reason
        case "json_invalid":
            return "the request is not JSON"
        case _:
            what = str(error["msg"]).removeprefix("Input ")
    return f"{field or 'The request'} {what}"


__all__ = ["NAMED", "refused_in_words"]
