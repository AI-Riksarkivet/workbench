"""A dataset's or table's name carries its source (``<source>:<id>``), and each source admits the ids its kind can hold.

A lakehouse id names its warehouse first (`docs/sjobod/COMMIT-EVENTS.md`: a one-segment namespace is a warehouse, which
holds no tables); any other source's datasets sit at any depth, the root included; a source naming one ``.lance`` table
holds that table alone; and no segment can be read as a path (empty, ``.``, ``..``, a slash or backslash, a control
character, a delimiter). The declaration is refused at load when a deployment could not be read as written: no source, a
declaration given twice, two sources of one name, two lakehouses, a key the allow-list does not hold (every documented
credential spelling among them; `workbench.source_keys`), a credential in a location, a REST lakehouse read as nobody,
a media entry whose prefix or location is relative, walks up, is not normalised or carries a credential, or whose
location is not a local path or reaches the filesystem's root or a credential mount, or a default dataset no source
holds; and a harmless key the old deny-list refused is accepted. A media service that
signs people in refuses to start beside a source the workbench decides for (its declared readers) unless the
workbench's own OpenFGA is wired, since unwired every check would allow, and beside a directory stand-in read as nobody,
which no check is ever asked of.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from hypothesis import given
from hypothesis import strategies as st
from pydantic import ValidationError

from annotator.core.config import AnnotatorSettings
from search.core.config import SearchSettings
from viewer.core.config import ViewerSettings
from workbench.media.config import GovernedMediaSettings, MediaSettings
from workbench.sources import qualify


SOURCES = [
    {"kind": "sjobod", "name": "lake", "dir": "/catalog", "identity": "none"},
    {"kind": "namespace", "name": "archive", "impl": "dir", "properties": {"root": "/archive"}},
    {"kind": "tables", "name": "one", "uri": "/data/scans.lance"},
]


def _settings(**env: object) -> MediaSettings:
    return MediaSettings.model_validate({"WORKBENCH_SOURCES": SOURCES, **env})


@pytest.mark.parametrize(
    ("qualified", "table", "source", "expected"),
    [
        pytest.param("lake~acme$bronze$scans", "pages", "lake", ["acme", "bronze", "scans", "pages"], id="lakehouse-nested"),
        pytest.param("archive~", "pages", "archive", ["pages"], id="root-of-a-namespace"),
        pytest.param("one~", "scans", "one", ["scans"], id="the-one-table"),
    ],
)
def test_a_table_is_its_sources_namespace_then_its_name(qualified: str, table: str, source: str, expected: list[str]) -> None:
    located = _settings().sources.table(qualified, table)
    assert (located.source.name, located.identifier) == (source, expected)


@pytest.mark.parametrize(
    ("qualified", "table", "error"),
    [
        pytest.param("acme$bronze", "pages", "names no source", id="no-source"),
        pytest.param("elsewhere~acme$bronze", "pages", "no source is named 'elsewhere'", id="undeclared-source"),
        pytest.param("lake~bronze", "pages", "not warehouse-qualified", id="lakehouse-one-segment"),
    ],
)
def test_a_name_its_source_could_not_hold_is_refused(qualified: str, table: str, error: str) -> None:
    with pytest.raises(ValueError, match=error):
        _settings().sources.table(qualified, table)


#: What a segment may never hold: a path's separators, a control character (Unicode's `Cc`, C0 and C1 both), the source
#: separator and the catalog's delimiter.
_REFUSED_CHARACTERS = "/\\~$"


def _segments(delimiter: str = "$") -> st.SearchStrategy[str]:
    """A segment a catalog can only read as a name: anything but the refused characters and the names of a path."""
    alphabet = st.characters(exclude_categories=["Cc"], exclude_characters=_REFUSED_CHARACTERS + delimiter)
    return st.text(alphabet, min_size=1, max_size=12).filter(lambda segment: segment not in (".", ".."))


#: Each kind of segment a catalog could read as a path or rejoin into another id, and the refusal that names it.
_REFUSALS = {"name": "names no table or namespace", "path": "holds a path or control character", "delimiter": "holds a delimiter an id is joined with"}


def _refused_segments(kind: str, delimiter: str = "$") -> st.SearchStrategy[str]:
    """A segment of one refused kind alone: a path's own name; or a name holding, anywhere in it, a path separator or a
    control character; or a delimiter an id is joined with."""
    if kind == "name":
        return st.sampled_from(["", ".", ".."])
    held = st.characters(categories=["Cc"]) | st.sampled_from("/\\") if kind == "path" else st.sampled_from(["~", "$", delimiter])
    filler = st.text(st.characters(exclude_categories=["Cc"], exclude_characters=_REFUSED_CHARACTERS + delimiter), max_size=4)
    return st.tuples(filler, held, filler).map("".join)


@given(source=st.sampled_from(["lake", "archive"]), identifier=st.lists(_segments(), max_size=4))
def test_every_id_of_name_segments_reads_back_as_its_source_and_segments(source: str, identifier: list[str]) -> None:
    sources = _settings().sources

    located = sources.locate(qualify(sources.named(source), identifier))

    assert (located.source.name, located.identifier) == (source, identifier)


@given(data=st.data())
def test_a_table_or_dataset_id_holding_any_segment_a_catalog_could_read_as_a_path_is_refused(data: st.DataObject) -> None:
    """The pair of the round trip above, through the same settings: a check that passed every id through fails here, by the
    refusal of the segment's kind. The refused segment is the table's name, or one of its dataset's segments (where a
    delimiter in it would only split it); a lakehouse's dataset names its warehouse and a namespace first, as it must."""
    source = data.draw(st.sampled_from(["lake", "archive"]))
    names = data.draw(st.lists(_segments(), min_size=2 if source == "lake" else 0, max_size=3))
    kind = data.draw(st.sampled_from(sorted(_REFUSALS)))
    refused = data.draw(_refused_segments(kind))
    # A delimiter in a dataset's id only splits it, and the empty id alone is the source's root.
    if data.draw(st.booleans()) and "$" not in refused and (refused or names):
        at = data.draw(st.integers(min_value=0, max_value=len(names)))
        dataset, table = [*names[:at], refused, *names[at:]], "pages"
    else:
        dataset, table = names, refused

    with pytest.raises(ValueError, match=_REFUSALS[kind]):
        _settings().sources.table(f"{source}~" + "$".join(dataset), table)


def test_a_source_naming_one_table_holds_no_other() -> None:
    with pytest.raises(ValueError, match="holds the one table 'scans'"):
        _settings().sources.table_named("one~other")


@pytest.mark.parametrize(
    ("declared", "error"),
    [
        pytest.param({}, "set exactly one of WORKBENCH_SOURCES_FILE", id="none"),
        pytest.param({"WORKBENCH_SOURCES_FILE": "FILE", "WORKBENCH_SOURCES": SOURCES}, "set exactly one of WORKBENCH_SOURCES_FILE", id="both"),
        pytest.param({"WORKBENCH_SOURCES": [SOURCES[0], {**SOURCES[1], "name": "lake"}]}, "source names must be distinct", id="one-name-twice"),
        pytest.param({"WORKBENCH_SOURCES": [SOURCES[0], {**SOURCES[0], "name": "lake2"}]}, "at most one source is a Sjöbod lakehouse", id="two-lakehouses"),
        pytest.param({"WORKBENCH_SOURCES": [{**SOURCES[0], "annotatable": False}]}, "Extra inputs are not permitted", id="a-lakehouse-marked"),
        *(
            pytest.param({"WORKBENCH_SOURCES": [{**SOURCES[2], "storage": {key: "x"}}]}, f"storage option {key!r} is not one", id=key)
            for key in (
                "aws_secret_access_key",
                "account_key",
                "azure_storage_account_key",
                "google_service_account_key",
                "service_account_key",
                "sas_token",
                "base_1.secret_access_key",
            )
        ),
        *(
            pytest.param({"WORKBENCH_SOURCES": [{**SOURCES[1], "properties": {"root": "/archive", key: "x"}}]}, f"property {key!r} is not one", id=key)
            for key in ("header.Authorization", "header.Cookie", "headers.Authorization", "storage.account_key")
        ),
        pytest.param(
            {"WORKBENCH_SOURCES": [{**SOURCES[2], "storage": {"google_service_account": "/etc/sa.json"}}]},
            "credential file outside",
            id="credential-file-elsewhere",
        ),
        pytest.param({"WORKBENCH_SOURCES": [{**SOURCES[2], "uri": "s3://me:pw@bucket/t.lance"}]}, "carries a user or password", id="userinfo"),
        pytest.param({"WORKBENCH_SOURCES": [{**SOURCES[2], "uri": "https://store/t.lance?X-Amz-Signature=abc"}]}, "query or fragment", id="presigned"),
        pytest.param(
            {"WORKBENCH_SOURCES": [{"kind": "sjobod", "name": "lake", "uri": "http://catalog", "identity": "none"}]},
            "never as nobody",
            id="rest-lakehouse-as-nobody",
        ),
        pytest.param(
            {"WORKBENCH_SOURCES": [{"kind": "namespace", "name": "x", "impl": "rest", "properties": {"uri": "http://c"}}]},
            "names no `locations`",
            id="rest-no-locations",
        ),
        pytest.param({"WORKBENCH_SOURCES": SOURCES, "WORKBENCH_DEFAULT_DATASET": "lake~bronze"}, "not warehouse-qualified", id="default-no-source-holds"),
        *(
            pytest.param({"WORKBENCH_SOURCES": [{**SOURCES[1], "media": [{"prefix": prefix, "location": location}]}]}, error, id=f"media-{case}")
            for case, prefix, location, error in (
                ("relative", "input/sv", "/media/sv", "is not absolute"),
                ("walks-up", "/input/../sv", "/media/sv", "walks up a directory"),
                ("not-normalised", "/input/sv", "/media//sv", "is not normalised"),
                ("credential", "s3://me:pw@bucket/sv", "/media/sv", "carries a user or password"),
                ("not-local", "/input/sv", "s3://bucket/sv", "is not a local path"),
                ("the-root", "/input/sv", "/", "the filesystem's root"),
                ("under-the-credentials", "/var/run/secrets/viewer", "/var/run/secrets/viewer", "where credentials are mounted"),
                ("above-the-credentials", "/input/sv", "/run", "where credentials are mounted"),
            )
        ),
    ],
)
def test_a_declaration_that_cannot_be_read_as_written_fails_the_settings(
    declared: dict[str, object], error: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("WORKBENCH_SOURCES")
    declaration = tmp_path / "sources.json"
    declaration.write_text(json.dumps({"sources": SOURCES}))
    given = {name: (str(declaration) if value == "FILE" else value) for name, value in declared.items()}
    with pytest.raises(ValidationError, match=error):
        MediaSettings.model_validate(given)


def test_the_declaration_file_is_what_the_settings_read(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("WORKBENCH_SOURCES")
    declaration = tmp_path / "sources.json"
    declaration.write_text(json.dumps({"sources": SOURCES}))
    assert [s.name for s in MediaSettings.model_validate({"WORKBENCH_SOURCES_FILE": str(declaration)}).sources.items] == ["lake", "archive", "one"]


def test_a_harmless_storage_key_the_deny_list_refused_is_accepted() -> None:
    harmless = {"aws_role_session_name": "workbench", "aws_role_arn": "arn:aws:iam::1:role/r", "region": "eu-north-1"}

    settings = MediaSettings.model_validate({"WORKBENCH_SOURCES": [{**SOURCES[2], "storage": harmless}]})

    assert settings.sources.named("one").model_dump()["storage"] == harmless


#: What a signed-in deployment cannot be served without: (the source it declares, the store's settings, the refusal).
UNDECIDED = {
    "self-authorized-without-the-store": (
        {**SOURCES[1], "readers": {"people": ["corp~ada"]}},
        {},
        r"the sources \['archive'\] are read only by their declared readers",
    ),
    "directory-stand-in-read-as-nobody": (
        SOURCES[0],
        {"WORKBENCH_FGA_ENABLED": "true", "WORKBENCH_FGA_API_URL": "http://fga.invalid:8080"},
        r"the sources \['lake'\] are directory catalogs standing in for a lakehouse",
    ),
}


@pytest.mark.parametrize(("declared", "store", "refusal"), UNDECIDED.values(), ids=UNDECIDED.keys())
@pytest.mark.parametrize("service", [ViewerSettings, SearchSettings, AnnotatorSettings], ids=["viewer", "search", "annotator"])
def test_a_service_signing_people_in_refuses_to_start_beside_a_source_nobody_decides_for_them(
    service: type[GovernedMediaSettings], declared: dict[str, object], store: dict[str, str], refusal: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The settings a pod reads at start, from its environment, with sign-in on: a source only its declared readers read,
    with no `WORKBENCH_FGA_*` (every check would allow), and a directory stand-in read as nobody, store or not (no check
    is ever asked of it), are each refused."""
    pod = {
        "WORKBENCH_OIDC_ENABLED": "true",
        "WORKBENCH_INSECURE_ALLOW_UNAUTHENTICATED": "false",
        "WORKBENCH_OIDC_ISSUER": "https://id.example",
        "WORKBENCH_OIDC_AUDIENCE": "workbench",
        "WORKBENCH_OIDC_IDP_ID": "corp",
        "WORKBENCH_SOURCES": json.dumps([declared]),
        **store,
    }
    monkeypatch.delenv("WORKBENCH_FGA_ENABLED", raising=False)
    for name, value in pod.items():
        monkeypatch.setenv(name, value)
    with pytest.raises(ValidationError, match=refusal):
        service()
