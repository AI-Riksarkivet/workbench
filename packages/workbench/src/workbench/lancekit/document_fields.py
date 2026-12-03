"""What a row is shown by that only its document's table holds, joined onto the row.

A descriptor's titles and details are read in every table that holds the column (`descriptor.Display`): a title or a
detail the document table holds and the row table does not is the document's, and every row of that document is shown
by it. A row read from the row table alone lacks it, and an item named from such a row is called by its key. The
viewer's hit doors and search's hits both join it here, the same way.
"""

from collections.abc import Mapping, Sequence
from typing import Any, Final

import lance

from workbench.lancekit.descriptor import Declared
from workbench.lancekit.introspect import TableInfo
from workbench.lancekit.predicate import isin


#: Documents per ``doc IN (...)`` read: a page of a thousand rows of a thousand documents is two reads, not one list of
#: a thousand values.
DOCUMENTS_PER_READ: Final = 500

#: A row's own length (`DatasetView.duration` reads it before the row's span): a document's whole length under that name
#: would make every part of the document as long as the document.
_ROW_OWN: Final = frozenset({"duration"})


def document_only_fields(declared: Declared, tables: Mapping[str, TableInfo], row_table: str) -> list[str]:
    """The declared titles and details the document table holds and ``row_table`` does not, in the descriptor's order;
    none where the dataset declares no document, or its document table does not hold its document key."""
    binding = declared.document
    if binding is None:
        return []
    row_info, doc_info = tables.get(row_table), tables.get(binding.table)
    if row_info is None or doc_info is None or doc_info.column(declared.identity.doc_key) is None:
        return []
    wanted = dict.fromkeys([*declared.display.title, *(m.field for m in declared.display.metadata)])
    return [f for f in wanted if f not in _ROW_OWN and row_info.column(f) is None and doc_info.column(f) is not None]


def attach_document_fields(documents: lance.LanceDataset, doc_key: str, fields: Sequence[str], rows: list[dict[str, Any]]) -> None:
    """Set ``fields`` on each row from its document's row of ``documents``, read ``DOCUMENTS_PER_READ`` documents at a
    time, never one read per row; a document not found leaves them null. The keys are matched as the column holds them:
    Lance refuses a text literal against a number column (pylance 15.0.0, measured: "could not convert to literal of
    type 'Int64'"). A read that fails raises what Lance raised, the rows left as they were.
    """
    docs = list(dict.fromkeys(row[doc_key] for row in rows if row.get(doc_key) is not None))
    if not fields or not docs:
        return
    by_doc: dict[Any, dict[str, Any]] = {}
    for start in range(0, len(docs), DOCUMENTS_PER_READ):
        batch = docs[start : start + DOCUMENTS_PER_READ]
        for doc in documents.to_table(columns=[doc_key, *fields], filter=isin(doc_key, batch)).to_pylist():
            by_doc[doc[doc_key]] = doc
    for row in rows:
        doc = by_doc.get(row.get(doc_key), {})
        for field in fields:
            row[field] = doc.get(field)
