"""A dataset's suggested descriptor, read as the caller from the tables their handle opened (`workbench.lancekit.suggestion`).

The viewer answers it to the form, and the annotator makes it again whenever a person's answers are built, so the
browser never states what the tables hold. Reading it samples the few columns whose values tell what they hold (each
media type column beside a blob, and the text columns a row table might keep word alignments in), each bounded in rows
and projected to that column alone: no blob is read.
"""

from __future__ import annotations

from workbench.lancekit.cells import as_it_is, read_slice, shortened
from workbench.lancekit.descriptor import DeclaredBy
from workbench.lancekit.registry import DatasetHandle
from workbench.lancekit.suggestion import DescriptorSuggestion, from_declared, from_stamp, sampled_columns, suggest


def _samples(handle: DatasetHandle) -> dict[tuple[str, str], list[str]]:
    """The first values of each column :func:`sampled_columns` names, as many rows as it says, each column read alone."""
    samples: dict[tuple[str, str], list[str]] = {}
    for table, column, rows in sampled_columns(handle.descriptor.tables):
        values = read_slice(handle.dataset(table), {column: as_it_is(column)}, shortened(), limit=rows).column(column).to_pylist()
        samples[(table, column)] = [value for value in values if isinstance(value, str)]
    return samples


def descriptor_suggestion(handle: DatasetHandle) -> DescriptorSuggestion:
    """The descriptor ``handle``'s tables tell, as its caller may read them: a dataset git's file declares is answered from
    that, every role stated by it; one its writer stamped, with the stamp's roles filled in for a person to keep or
    change; any other from its tables alone. One a person described carries their answers beside it."""
    descriptor = handle.descriptor
    if descriptor.declared is not None and descriptor.declared_by is DeclaredBy.FILE:
        return from_declared(descriptor.id, descriptor.declared, descriptor.tables, descriptor.declared_by)
    samples = _samples(handle)
    if descriptor.stamp is not None:
        suggestion = from_stamp(descriptor.id, descriptor.stamp, descriptor.tables, samples)
    else:
        suggestion = suggest(descriptor.id, descriptor.tables, samples)
    if descriptor.declared_by is DeclaredBy.PERSON:
        return suggestion.model_copy(update={"declared_by": DeclaredBy.PERSON, "answers": descriptor.person_answers})
    return suggestion
