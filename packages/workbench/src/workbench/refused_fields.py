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
#: A field's own name, as opposed to what Pydantic adds of its own to a place (`function-after[...]`).
_FIELD: Final = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
#: What Pydantic calls a union's branch in a place: a type's own name, or a model's, where a field's begins with a small letter.
_BRANCH: Final = re.compile(r"str|int|float|bool|none|bytes|date|datetime|[A-Z][A-Za-z0-9_]*")
#: The most of a field's name that is said: an unknown one is the sender's own, of any length.
_NAME_CHARS: Final = 100


def refused_in_words(errors: Sequence[Mapping[str, Any]]) -> str:
    """The refusals of `RequestValidationError.errors()` as one line, the first `NAMED` fields by name."""
    # A union refuses once a branch: what each would take is one line of the field.
    told: dict[str, list[str]] = {}
    for error in errors:
        field, what = _said(error)
        told.setdefault(field, []).append(what)
    said = [field + " or".join(dict.fromkeys(whats)) for field, whats in told.items()]
    more = len(said) - NAMED
    return "; ".join([*said[:NAMED], *([f"and {more} more"] if more > 0 else [])])


def _one_of(plural: str) -> str:
    """What one of a list's entries is called, from the list's own name: `classes` holds a class, `keys` a key."""
    if plural.endswith("ies"):
        return plural.removesuffix("ies") + "y"
    return plural.removesuffix("es") if plural.endswith("sses") else plural if plural.endswith("us") else plural.removesuffix("s")


def _named(loc: Sequence[int | str], *, unknown: bool) -> str:
    """The field at ``loc``: its name, then the numbered entries it is in, the innermost first. An object that only
    groups fields is left out, since what it is called says nothing a person sees. ``unknown`` is a field this does not
    take, called as the sender called it."""
    within = loc[1 if loc and loc[0] in _PARTS else 0 :]
    named = within[:-1] if unknown else within
    places = [place for place in named if isinstance(place, int) or (_FIELD.fullmatch(place) and not _BRANCH.fullmatch(place))]
    places += within[len(named) :]
    numbered = [f"{_one_of(name)} {index + 1}" for name, index in pairwise(places) if isinstance(name, str) and isinstance(index, int)]
    own = [places[-1]] if places and isinstance(places[-1], str) else []
    words = " of ".join([*own, *reversed(numbered)]).replace("_", " ")
    shown = words if len(words) <= _NAME_CHARS else f"{words[:_NAME_CHARS]}…"
    return shown[:1].upper() + shown[1:]


def _said(error: Mapping[str, Any]) -> tuple[str, str]:
    """The field refused, and what is said of it after its name."""
    field = _named(error["loc"], unknown=error["type"] == "extra_forbidden")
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
                return field, f": {bound} entries"
            what = f"takes {bound} characters"
        case "string_pattern_mismatch":
            what = "is not written in the form it takes"
        case "value_error":
            reason = str(error["msg"]).removeprefix("Value error, ")
            return field, f": {reason}" if field else reason
        case "json_invalid":
            return "", "the request is not JSON"
        case _:
            what = str(error["msg"]).removeprefix("Input ")
    return field or "The request", f" {what}"


__all__ = ["NAMED", "refused_in_words"]
