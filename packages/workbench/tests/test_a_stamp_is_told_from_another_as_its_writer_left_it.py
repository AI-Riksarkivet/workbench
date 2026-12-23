"""What tells one stamp of a pipeline's from another, which a person's record over it keeps (ADR 0048)."""

from __future__ import annotations

from workbench.lancekit.descriptor import Declared, stamp_digest


def test_a_stamp_naming_no_graph_binding_keeps_the_digest_records_already_hold() -> None:
    stamp = {
        "identity": {"key_fields": ["doc_id"]},
        "search": {"row_table": "chunks"},
        "capabilities": {"graph": "kg_entities"},
        "graph_presets": {"clip_title_column": "title"},
    }

    # Computed by the revision before a description could state a graph (b16c6b32): a record set over this stamp holds it,
    # and another digest now would tell its reader that the pipeline has stamped the dataset anew.
    assert stamp_digest(Declared.model_validate(stamp)) == "bc01068192c4652f9bd27fb18fa43d32a7755fbeee771f7cee7be3ba0ff9d96c"
