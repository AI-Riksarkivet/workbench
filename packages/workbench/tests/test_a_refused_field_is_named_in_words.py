"""A request whose fields are refused is answered which field and what it may hold, in words a person reads, beside the
places and Pydantic's own words for a program."""

from __future__ import annotations

import logging
from typing import Annotated, Any

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import AfterValidator, BaseModel, ConfigDict, Field

from workbench.ns_errors import install_problem_handlers


def _not_empty(text: str) -> str:
    if text != "" and not text.strip():
        raise ValueError("holds only spaces")
    return text


class _Class(BaseModel):
    name: Annotated[str, Field(min_length=1, max_length=8)]


class _Labels(BaseModel):
    classes: list[_Class] = Field(default_factory=list, max_length=5)


class _Ask(BaseModel):
    model_config = ConfigDict(extra="forbid")

    #: Its length is checked after its content, which Pydantic refuses as it does a list's.
    title: Annotated[str, AfterValidator(_not_empty), Field(max_length=1200)]
    lease_seconds: int = Field(default=1, gt=0)
    labels: _Labels = Field(default_factory=_Labels)
    slug: Annotated[str, Field(pattern=r"^[a-z]+$")] = "a"
    categories: list[int | str] = Field(default_factory=list)


@pytest.mark.parametrize(
    ("body", "said"),
    [
        pytest.param({"title": "x" * 1201}, "Title takes at most 1,200 characters", id="too-long"),
        pytest.param({"title": "  "}, "Title: holds only spaces", id="a-rule-of-its-own"),
        pytest.param({}, "Title is missing", id="missing"),
        pytest.param({"title": "a", "lease_seconds": 0}, "Lease seconds should be greater than 0", id="pydantics-own-words"),
        pytest.param({"title": "a", "colour": "red"}, "Colour is not something this takes", id="unknown"),
        pytest.param({"title": "a", "labels": {"classes": [{"name": "a"}, {"name": ""}]}}, "Name of class 2 cannot be empty", id="nested"),
        pytest.param({"title": "a", "labels": {"classes": [{"name": "a"}] * 6}}, "Classes: at most 5 entries", id="a-list"),
        pytest.param({"title": "a", "slug": "My Project"}, "Slug is not written in the form it takes", id="a-pattern"),
        pytest.param(
            {"title": "a", "categories": ["a", [1]]}, "Category 2 should be a valid integer or should be a valid string", id="a-unions-branches-are-one-field"
        ),
        pytest.param({"title": "a", "K" * 5000: 1}, f"{'K' * 100}… is not something this takes", id="an-unknown-one-of-any-length"),
        pytest.param([], "The request should be a valid dictionary or object to extract fields from", id="no-field"),
        pytest.param(
            {"title": "a", "labels": {"classes": [{"name": "x" * 9}] * 5}},
            "Name of class 1 takes at most 8 characters; Name of class 2 takes at most 8 characters; Name of class 3 takes at most 8 characters; and 2 more",
            id="many",
        ),
    ],
)
def test_a_refusal_says_which_field_and_what_it_may_hold(body: Any, said: str) -> None:
    app = FastAPI()
    install_problem_handlers(app, logging.getLogger("test"))

    @app.post("/ask")
    def ask(asked: _Ask) -> None: ...

    with TestClient(app) as client:
        answer = client.post("/ask", json=body)

    assert (answer.status_code, answer.json()["detail"]) == (422, said)
