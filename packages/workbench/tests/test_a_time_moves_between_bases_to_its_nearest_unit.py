"""A label's time moves from one time base to another as the unit whose start is nearest its own, a half rounding up
(`workbench.media_time.TimeBase.rebase`, the rule `annotator.item_time.in_item_base` reads a migrated row by): so a
unit moved to a base that divides it evenly and back is the unit it was, and moving keeps the order of two times.
"""

from __future__ import annotations

from fractions import Fraction

from hypothesis import given
from hypothesis import strategies as st

from workbench.media_time import INT32_MAX, INT64_MAX, TimeBase


units = st.integers(min_value=0, max_value=INT64_MAX)


def _bases(longest_den: int = INT32_MAX) -> st.SearchStrategy[TimeBase]:
    """A unit's length: any positive fraction in lowest terms whose terms fit int32, as `AVRational` holds it."""
    terms = st.tuples(st.integers(min_value=1, max_value=INT32_MAX), st.integers(min_value=1, max_value=longest_den))
    return terms.map(lambda t: Fraction(*t)).filter(lambda s: s.numerator <= INT32_MAX).map(TimeBase.of)


@given(data=st.data(), finer=st.integers(min_value=1, max_value=1_000_000))
def test_a_unit_moved_to_a_base_that_divides_it_and_back_is_the_unit_it_was(data: st.DataObject, finer: int) -> None:
    base = data.draw(_bases(INT32_MAX // finer))
    unit = data.draw(st.integers(min_value=0, max_value=INT64_MAX // finer))
    fine = TimeBase.of(Fraction(base.num, base.den * finer))

    there = base.rebase(unit, fine)

    assert (there, fine.rebase(there, base)) == (unit * finer, unit)


@given(source=_bases(), target=_bases(), first=units, second=units)
def test_a_time_moves_to_the_unit_whose_start_is_nearest_and_two_times_keep_their_order(source: TimeBase, target: TimeBase, first: int, second: int) -> None:
    """The pair of the round trip: a rebase that only multiplied, or that floored, fails here."""
    earlier, later = sorted((first, second))

    moved = source.rebase(earlier, target), source.rebase(later, target)

    off = target.seconds(moved[0]) - source.seconds(earlier)
    half = Fraction(target.num, 2 * target.den)
    assert -half < off <= half, f"unit {earlier} of {source.num}/{source.den} s moved {off} s from its start"
    assert moved[0] <= moved[1]
