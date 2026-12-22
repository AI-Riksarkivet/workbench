"""What a row is shown by that only its document's table holds, joined onto the row.

A descriptor's titles and details are read in every table that holds the column (`descriptor.Display`): a title or a
detail the document table holds and the row table does not is the document's, and every row of that document is shown
by it. A row read from the row table alone lacks it, and an item named from such a row is called by its key. The
viewer's hit doors and search's hits both join it here, the same way.
"""

from collections.abc import Mapping, Sequence
from typing import Final

import lance
import pyarrow as pa
import pyarrow.compute as pc

from workbench.arrow_answers import compute, key_of, take_matching
from workbench.lancekit.descriptor import Declared
from workbench.lancekit.introspect import TableInfo
from workbench.lancekit.read_summary import scan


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


def attach_document_fields(documents: lance.LanceDataset, doc_key: str, fields: Sequence[str], rows: pa.Table) -> pa.Table:
    """``rows`` with ``fields`` appended, each row's from its document's row of ``documents`` with the document table's
    own types, read ``DOCUMENTS_PER_READ`` documents at a time, never one read per row; a document not found leaves them
    null. The keys are asked as an Arrow expression over the document table's own key type, which Lance takes as a filter
    (pylance 15.0.0, measured 2026-12-05), so no key passes through SQL text. A read that fails raises what Lance raised.
    """
    if not fields or rows.num_rows == 0 or doc_key not in rows.column_names:
        return rows
    docs = compute("unique", rows.column(doc_key).drop_null()).cast(documents.schema.field(doc_key).type)
    read: list[pa.Table] = []
    for start in range(0, len(docs), DOCUMENTS_PER_READ):
        batch = docs.slice(start, DOCUMENTS_PER_READ)
        read.append(scan(documents, columns=[doc_key, *fields], filter=pc.field(doc_key).isin(batch)))
    found = pa.concat_tables(read) if read else documents.schema.empty_table().select([doc_key, *fields])
    matched = take_matching(rows, key_of(rows, [doc_key]), found, key_of(found, [doc_key]))
    for field in fields:
        rows = rows.append_column(found.schema.field(field), matched.column(field))
    return rows
