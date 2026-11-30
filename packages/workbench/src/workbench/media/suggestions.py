"""A dataset's suggested descriptor, read as the caller from the tables their handle opened (`workbench.lancekit.suggestion`).

The viewer answers it to the form, and the annotator makes it again whenever a person's answers are built, so the
browser never states what the tables hold. Reading it samples each media type column beside a blob, bounded and
projected to that column alone: no blob is read.
"""

from __future__ import annotations

from workbench.lancekit.descriptor import DeclaredBy
from workbench.lancekit.registry import DatasetHandle
from workbench.lancekit.suggestion import MIME_SAMPLE_ROWS, DescriptorSuggestion, from_declared, mime_columns, suggest


def _mime_samples(handle: DatasetHandle) -> dict[tuple[str, str], list[str]]:
    """The first :data:`MIME_SAMPLE_ROWS` values of each media type column beside a blob, each read alone."""
    samples: dict[tuple[str, str], list[str]] = {}
    for table, column in mime_columns(handle.descriptor.tables):
        values = handle.dataset(table).to_table(columns=[column], limit=MIME_SAMPLE_ROWS).column(column).to_pylist()
        samples[(table, column)] = [value for value in values if isinstance(value, str)]
    return samples


def descriptor_suggestion(handle: DatasetHandle) -> DescriptorSuggestion:
    """The descriptor ``handle``'s tables tell, as its caller may read them: a dataset git's file or its writer's stamp
    declares is answered from that, every role stated by it; any other is suggested afresh, beside the answers of the
    person who described it, if one did."""
    descriptor = handle.descriptor
    if descriptor.declared is not None and descriptor.declared_by in (DeclaredBy.FILE, DeclaredBy.STAMP):
        return from_declared(descriptor.id, descriptor.declared, descriptor.tables, descriptor.declared_by)
    suggestion = suggest(descriptor.id, descriptor.tables, _mime_samples(handle))
    if descriptor.declared_by is DeclaredBy.PERSON:
        return suggestion.model_copy(update={"declared_by": DeclaredBy.PERSON, "answers": descriptor.person_answers})
    return suggestion
