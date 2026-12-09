"""A media item's time base: how long one of its units is, in seconds, as an exact fraction.

A label's time is a whole number of these units (`docs/PUBLISHED-LABELS.md` § Time): a film's frame, counted from 0 at
the film's own frame rate, or a recording's sample at its own sample rate. So a film at 25 frames a second has the time
base 1/25 and a 48 kHz recording 1/48000, and a moment is exact at any length, where float seconds are not (float32
seconds hold frame 269,999 of a 25 fps film, at 2 h 59 min, inside frame 269,998).

A fraction, never a float: an NTSC film's frame is 1001/30000 s, which no binary float holds. ``num`` and ``den`` are
FFmpeg's ``AVRational`` widths (int32). An item's time base is its dataset's to declare, in two columns of its documents
table the descriptor names (`workbench.lancekit.descriptor.TimeBaseColumns`), written by the pipeline that made it.
"""

from __future__ import annotations

import math
from fractions import Fraction
from typing import Annotated, Final, Self

from pydantic import BaseModel, ConfigDict, Field, model_validator


#: The largest numerator or denominator a time base holds: int32, as `AVRational` and the tables' columns hold it.
INT32_MAX: Final = 2**31 - 1
#: The largest unit number a label's time holds: int64, the tables' column.
INT64_MAX: Final = 2**63 - 1

#: One side of a time base's fraction.
Term = Annotated[int, Field(ge=1, le=INT32_MAX)]
#: A moment of a media item, in its units from the start: a frame number or a sample number.
Unit = Annotated[int, Field(ge=0, le=INT64_MAX)]


class TimeBase(BaseModel):
    """The length of one unit of a media item, ``num / den`` seconds, in lowest terms."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    num: Term
    den: Term

    @model_validator(mode="after")
    def _in_lowest_terms(self) -> Self:
        # One spelling for each length, so two rows of one item compare equal by their terms (1/25, never 2/50).
        if math.gcd(self.num, self.den) != 1:
            raise ValueError(f"a time base is written in lowest terms, not {self.num}/{self.den}")
        return self

    @classmethod
    def of(cls, seconds: Fraction) -> Self:
        """The time base whose unit is ``seconds`` long, in lowest terms whatever terms it was written in.

        Raises:
            ValueError: ``seconds`` is not positive, or its terms pass int32.
        """
        if seconds <= 0:
            raise ValueError(f"a unit of time is longer than nothing, not {seconds} s")
        return cls(num=seconds.numerator, den=seconds.denominator)

    def seconds(self, unit: int) -> Fraction:
        """Where ``unit`` begins, in seconds from the start, exactly."""
        return Fraction(unit * self.num, self.den)

    def rebase(self, unit: int, to: TimeBase) -> int:
        """``unit`` of this base as the unit of ``to`` whose start is nearest its start, a half rounding up.

        Nearest, not the unit the moment falls in: a time kept in a finer base than its media's (a migrated row, in
        microseconds) was rounded to that base from a moment at a unit's start, and can sit just below it. Frame 269,999
        of a 25 fps film, kept as float32 seconds and then as microseconds, is 10,799,959,961 µs, 0.001 of a frame before
        its start: rounding names it, flooring names frame 269,998. In integers, so no float rounds it again.
        """
        if self == to:
            return unit
        numerator, denominator = unit * self.num * to.den, self.den * to.num
        return (2 * numerator + denominator) // (2 * denominator)


#: The base a label written in seconds was migrated to: a microsecond, until its item's own base is known.
MICROSECONDS: Final = TimeBase(num=1, den=1_000_000)


__all__ = ["INT32_MAX", "INT64_MAX", "MICROSECONDS", "Term", "TimeBase", "Unit"]
