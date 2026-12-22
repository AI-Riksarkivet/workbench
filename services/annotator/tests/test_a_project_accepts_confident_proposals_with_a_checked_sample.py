"""A project may accept a model's confident proposals with no person, and a person checks a drawn share (ADR 0031).

The annotator's real doors over HTTP on a real PostgreSQL: a model's proposals arrive through the canvas's save door, as
both surfaces that ask a model save them; the project's setting is a manager's `PATCH /projects/{id}`; what became of the
proposals is read at `GET /projects/{id}/models`. With the setting off, ADR 0019 holds: that is pinned beside its other
rules, in `test_assist_asks_a_model_endpoint.py`.
"""

from __future__ import annotations

import asyncio
from typing import Any, cast

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from annotator.api.security import current_subject
from annotator.model_endpoint import stand_in
from annotator.projects.models import Shape
from annotator.projects.publish import build_plan
from annotator.state.store import AnnotatorStore
from tests.annotator_state import stored_work
from tests.model_item import UNIT, WORK, Build, issue


SOURCE = f"model:{stand_in.DETECTOR}"


def _proposal(shape_id: str, score: float = 0.99, **fields: object) -> dict[str, object]:
    """A model's proposal as a surface that asked the model saves it."""
    return {
        "id": shape_id, "shape_type": "bbox", "x": 1, "y": 1, "width": 2, "height": 2, "label": "seal", "status": "prediction",
        "source": SOURCE, "model_version": stand_in.VERSION, "confidence": score, **fields,
    }  # fmt: skip


def _asked(client: TestClient, *rows: dict[str, object]) -> list[dict[str, object]]:
    """``rows``, issued on the item as the assist door issues a model's answer: what a save may bring as its proposals."""
    issue(client, "t1", *rows)
    return list(rows)


def _save(client: TestClient, base: int, **body: object) -> httpx.Response:
    return client.post(f"/api/annotations/{UNIT}", params=WORK, json={"base_version": base, **body})


def _auto(client: TestClient, *, sample_rate: float, threshold: float = 0.9) -> None:
    switched = client.patch("/projects/p1", json={"auto_accept": {"enabled": True, "threshold": threshold, "sample_rate": sample_rate}})
    assert switched.status_code == 200, switched.text


def _task(client: TestClient) -> dict[str, Any]:
    return client.get("/tasks/t1", params={"project": "p1"}).json()


def _outcome(client: TestClient) -> dict[str, Any]:
    versions = client.get("/projects/p1/models").json()["versions"]
    assert [(v["model"], v["version"]) for v in versions] == [(stand_in.DETECTOR, stand_in.VERSION)]
    return versions[0]


def _store(client: TestClient) -> AnnotatorStore:
    return cast("FastAPI", client.app).state.store


def test_a_manager_sets_automatic_acceptance_and_the_project_says_who_and_when(client_for: Build, caplog: pytest.LogCaptureFixture) -> None:
    client = client_for(None)
    assert client.get("/projects/p1").json()["project"]["auto_accept"] == {
        "enabled": False,
        "threshold": 0.95,
        "sample_rate": 0.01,
        "set_by": None,
        "set_at": None,
    }
    cast("FastAPI", client.app).dependency_overrides[current_subject] = lambda: "mia"

    with caplog.at_level("INFO", logger="workbench.audit"):
        _auto(client, sample_rate=0.05)

    stored = client.get("/projects/p1").json()["project"]["auto_accept"]
    assert {k: stored[k] for k in ("enabled", "threshold", "sample_rate", "set_by")} == {
        "enabled": True,
        "threshold": 0.9,
        "sample_rate": 0.05,
        "set_by": "mia",
    }
    assert stored["set_at"] is not None
    # Shown by the name the person last signed in under, as every read that names a principal answers it.
    portal = client.portal
    assert portal is not None
    portal.call(_store(client).remember_person, "mia", "Mia Holm")
    assert client.get("/projects/p1").json()["people"] == {"mia": "Mia Holm"}
    (record,) = [r.__dict__ for r in caplog.records if r.name == "workbench.audit"]
    assert (record["audit.subject"], record["audit.auto_accept"], record["audit.auto_accept_threshold"], record["audit.auto_accept_sample_rate"]) == (
        "mia",
        True,
        0.9,
        0.05,
    )


def test_a_change_of_one_part_of_automatic_acceptance_leaves_the_others_as_they_stand(client_for: Build, caplog: pytest.LogCaptureFixture) -> None:
    """Two managers on the project's settings: one switches it off while the other, whose page still shows it on, changes
    the share checked. It stays off, and each change's audit record holds the setting as it stood after it."""
    client = client_for(None)
    _auto(client, sample_rate=0.05)
    caplog.clear()

    with caplog.at_level("INFO", logger="workbench.audit"):
        for change in ({"enabled": False}, {"sample_rate": 0.2}):
            changed = client.patch("/projects/p1", json={"auto_accept": change})
            assert changed.status_code == 200, changed.text

    stored = client.get("/projects/p1").json()["project"]["auto_accept"]
    assert (stored["enabled"], stored["threshold"], stored["sample_rate"]) == (False, 0.9, 0.2)
    records = [r.__dict__ for r in caplog.records if r.name == "workbench.audit"]
    assert [(r["audit.auto_accept"], r["audit.auto_accept_threshold"], r["audit.auto_accept_sample_rate"]) for r in records] == [
        (False, 0.9, 0.05),
        (False, 0.9, 0.2),
    ]


def test_an_item_whose_proposals_all_meet_the_threshold_is_accepted_by_its_model_and_marked(client_for: Build) -> None:
    """Drawn for no check (a sample rate of 0); an item drawn for one is the check's own test below."""
    client = client_for(None)
    _auto(client, sample_rate=0.0)

    saved = _save(client, 0, inserts=_asked(client, _proposal("s0"), _proposal("s1", score=0.9)))

    assert (saved.status_code, saved.json()["automatic"]) == (200, "accepted"), saved.text
    task = _task(client)
    assert (task["state"], task["assignee"], task["submitted_by"]) == ("accepted", None, None)
    acceptance = task["auto_acceptance"]
    assert (acceptance["checked"], acceptance["asked_by"], acceptance["models"], acceptance["shape_ids"]) == (
        False,
        "anon",
        [{"model": stand_in.DETECTOR, "version": stand_in.VERSION}],
        ["s0", "s1"],
    )
    shapes = stored_work(client, "t1")["shapes"]
    assert [(s["status"], s["auto_accepted"], s["model_version"], s["confidence"]) for s in shapes] == [
        ("accepted", True, stand_in.VERSION, 0.99),
        ("accepted", True, stand_in.VERSION, 0.9),
    ]
    assert (_outcome(client)["accepted_automatically"], _outcome(client)["checks_waiting"]) == (2, 0)


def test_a_second_arrival_racing_the_first_does_not_accept_the_item_twice(client_for: Build) -> None:
    client = client_for(None)
    _auto(client, sample_rate=0.0)
    store, portal = _store(client), client.portal
    assert portal is not None

    # Two answers, each the whole of what its model was asked for.
    _asked(client, _proposal("s0"))
    _asked(client, _proposal("s1"))

    def arrival(shape_id: str) -> Any:
        shape = Shape.model_validate(_proposal(shape_id) | {"shape_id": shape_id})
        return store.change_draft(
            "t1", author="anon", change=lambda draft, _now: ([*(draft.shapes if draft else []), shape], []), base_revision=None, require_base=False
        )

    async def race() -> list[object]:
        return await asyncio.gather(arrival("s0"), arrival("s1"), return_exceptions=True)

    outcomes = portal.call(race)

    assert sorted(type(o).__name__ for o in outcomes) == ["Draft", "IllegalTransition"], outcomes
    events = [t["event"] for t in _task(client)["transitions"]]
    assert events.count("auto_accept") == 1, events


def test_a_row_a_client_only_claims_a_model_made_is_refused_and_counted_as_nobodys(client_for: Build) -> None:
    """A model's row is one the workbench asked the model for on the item: a save that claims one it never issued, at a
    score that would take the item past every person, is refused at the door, and nothing is accepted or counted."""
    client = client_for(None)
    _auto(client, sample_rate=0.0)

    forged = _save(client, 0, inserts=[_proposal("mine", score=1.0)])

    assert forged.status_code == 422, forged.text
    assert "which the workbench did not ask for it on this item" in forged.json()["detail"]
    assert (_task(client)["state"], _task(client)["auto_acceptance"]) == ("claimed", None)
    assert client.get("/projects/p1/models").json()["versions"] == []


def test_proposals_the_items_ontology_refuses_leave_it_with_its_holder_who_reads_why(client_for: Build) -> None:
    client = client_for(None)
    _auto(client, sample_rate=0.0)

    saved = _save(client, 0, inserts=_asked(client, _proposal("z", label="zebra")))

    assert saved.status_code == 200, saved.text
    assert saved.json()["automatic"] is None
    assert "the model's proposals were not accepted automatically" in saved.json()["automatic_refused"]
    assert "zebra" in saved.json()["automatic_refused"]
    assert (_task(client)["state"], _task(client)["auto_acceptance"]) == ("claimed", None)


@pytest.mark.parametrize(
    "changed",
    [
        pytest.param({"label": "stamp"}, id="class-changed-as-saved"),
        pytest.param({"metadata": '{"pose":"sitting"}'}, id="attributes-added-as-saved"),
        pytest.param(None, id="class-changed-after-saving"),
    ],
)
def test_a_proposal_a_person_changed_is_no_longer_the_models_to_accept(client_for: Build, changed: dict[str, str] | None) -> None:
    """A person changes a proposal, in any field, as the save brings it or after, with the setting off; once it is on, a
    confident proposal arriving beside the changed one does not take the item past every person."""
    client = client_for(None)
    issue(client, "t1", _proposal("s0"))
    if changed is not None:
        version = _save(client, 0, inserts=[_proposal("s0") | changed]).json()["version"]
    else:
        version = _save(client, 0, inserts=[_proposal("s0")]).json()["version"]
        version = _save(client, version, edits=[{"id": "s0", "label": "stamp"}]).json()["version"]
    _auto(client, sample_rate=0.0)

    saved = _save(client, version, inserts=_asked(client, _proposal("s1")))

    assert (saved.status_code, saved.json()["automatic"]) == (200, None), saved.text
    assert _task(client)["state"] == "claimed"


def test_proposals_a_person_removed_and_brings_back_are_theirs_to_settle_and_never_accepted_by_the_model(client_for: Build) -> None:
    """The canvas's undo of "Remove all proposals" saves them again by their own ids: they arrived before, so they are
    not a new arrival (owner, 2026-12-13), and the item stays with its holder to keep or reject them."""
    client = client_for(None)
    proposals = _asked(client, _proposal("s0"), _proposal("s1"))
    version = _save(client, 0, inserts=proposals).json()["version"]
    version = _save(client, version, deletes=["s0", "s1"]).json()["version"]
    _auto(client, sample_rate=0.0)

    saved = _save(client, version, inserts=proposals)

    assert (saved.status_code, saved.json()["automatic"]) == (200, None), saved.text
    task = _task(client)
    assert (task["state"], task["assignee"], task["auto_acceptance"]) == ("claimed", "anon", None)
    shapes = stored_work(client, "t1")["shapes"]
    assert [(s["shape_id"], s["status"], s["auto_accepted"]) for s in shapes] == [("s0", "prediction", False), ("s1", "prediction", False)]
    assert _outcome(client)["accepted_automatically"] == 0


def test_an_answer_saved_in_part_is_a_persons_choice_and_what_was_left_out_counts_removed(client_for: Build) -> None:
    client = client_for(None)
    _auto(client, sample_rate=0.0)
    issue(client, "t1", _proposal("sure"), _proposal("unsure", score=0.4))

    saved = _save(client, 0, inserts=[_proposal("sure")])

    assert (saved.status_code, saved.json()["automatic"]) == (200, None), saved.text
    assert _task(client)["state"] == "claimed"
    assert {k: _outcome(client)[k] for k in ("proposed", "waiting", "removed")} == {"proposed": 2, "waiting": 1, "removed": 1}


def test_a_reopened_item_is_peoples_work_and_publishes_as_a_persons_acceptance(client_for: Build) -> None:
    client = client_for(None)
    _auto(client, sample_rate=0.0)
    assert _save(client, 0, inserts=_asked(client, _proposal("s0"))).json()["automatic"] == "accepted"
    app = cast("FastAPI", client.app)

    for who, event in (("anon", "reopen"), ("anon", "claim"), ("anon", "submit"), ("rita", "accept")):
        app.dependency_overrides[current_subject] = lambda who=who: who
        fired = client.post("/tasks/t1/events", params={"project": "p1"}, json={"event": event})
        assert fired.status_code == 200, (event, fired.text)

    task = _task(client)
    assert (task["auto_acceptance"]["closed_at"] is not None, task["auto_acceptance"]["check"]) == (True, None)
    store, portal = _store(client), client.portal
    assert portal is not None
    project, held, draft = portal.call(store.get_project, "p1"), portal.call(store.get_task, "t1"), portal.call(store.get_draft, "t1")
    assert project is not None and held is not None and held.reviewed_at is not None
    (row,) = build_plan(project, [(held, draft)], publish_id="pub", published_at=held.reviewed_at).rows
    assert (row["accepted_by"], row["accepted_kind"], row["auto_threshold"]) == ("anon", "person", None)
    assert _outcome(client)["checks_waiting"] == 0


@pytest.mark.parametrize(
    ("decide", "overturned", "left"),
    [
        pytest.param([("accept", {})], False, [("accepted", True)], id="upheld"),
        pytest.param([("request_changes", {})], True, [("prediction", False)], id="sent-back-is-the-models-to-settle-again"),
        pytest.param([("save", {"edits": [{"id": "s0", "label": "stamp"}]}), ("accept", {})], True, [("accepted", False)], id="a-label-changed"),
    ],
)
def test_a_persons_check_upholds_or_overturns_the_model_and_the_project_counts_it(
    client_for: Build, decide: list[tuple[str, dict[str, object]]], overturned: bool, left: list[tuple[str, bool]]
) -> None:
    client = client_for(None)
    _auto(client, sample_rate=1.0)
    saved = _save(client, 0, inserts=_asked(client, _proposal("s0"))).json()
    version = saved["version"]
    # Drawn for a person's check: accepted by the model, and handed to review, where it waits.
    assert (saved["automatic"], _task(client)["state"], _outcome(client)["checks_waiting"]) == ("check", "in_review", 1)
    # Whoever's save brought the proposals does not check them, as nobody reviews their own submission.
    own = client.post("/tasks/t1/events", params={"project": "p1"}, json={"event": decide[-1][0]})
    assert (own.status_code, own.json()["detail"]) == (403, "a reviewer may not review their own submission"), own.text
    cast("FastAPI", client.app).dependency_overrides[current_subject] = lambda: "rita"

    for event, body in decide:
        if event == "save":
            version = _save(client, version, **body).json()["version"]
            continue
        decided = client.post("/tasks/t1/events", params={"project": "p1"}, json={"event": event})
        assert decided.status_code == 200, decided.text

    check = _task(client)["auto_acceptance"]["check"]
    assert (check["by"], check["overturned"]) == ("rita", overturned)
    shapes = stored_work(client, "t1")["shapes"]
    assert [(s["status"], s["auto_accepted"]) for s in shapes] == left
    outcome = _outcome(client)
    assert (outcome["checked"], outcome["overturned"], outcome["overturn_rate"]) == (1, int(overturned), float(overturned))


def test_what_people_did_with_a_model_versions_proposals_is_counted_kept_changed_and_removed(client_for: Build) -> None:
    client = client_for(None)
    version = _save(client, 0, inserts=_asked(client, _proposal("kept"), _proposal("changed"), _proposal("removed"), _proposal("waiting"))).json()["version"]
    version = _save(client, version, edits=[{"id": "changed", "label": "stamp"}, {"id": "kept", "status": "accepted"}], deletes=["removed"]).json()["version"]
    _save(client, version, edits=[{"id": "changed", "status": "accepted"}])

    outcome = _outcome(client)

    assert {k: outcome[k] for k in ("proposed", "waiting", "kept", "changed", "removed", "accepted_automatically")} == {
        "proposed": 4,
        "waiting": 1,
        "kept": 1,
        "changed": 1,
        "removed": 1,
        "accepted_automatically": 0,
    }
