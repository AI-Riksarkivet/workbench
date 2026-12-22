"""What search asks a vLLM server to rerank, and how it reads the scores that come back."""

from __future__ import annotations

import json

import httpx
import pytest
import respx

from search.services.encoders.base import Deadline
from search.services.encoders.reranker import VLLMReranker


SERVER = "http://rerank.invalid"


def _scores(router: respx.MockRouter, scores: dict[int, float]) -> respx.Route:
    """The server's rerank door, answering ``scores`` by document index, in the order given."""
    results = [{"index": index, "relevance_score": score} for index, score in scores.items()]
    return router.post(f"{SERVER}/v1/rerank").mock(return_value=httpx.Response(200, json={"results": results}))


def test_a_rerank_leaves_the_prompt_to_the_server_and_bounds_what_it_reads(respx_mock: respx.MockRouter) -> None:
    """The server's chat template writes the model's prompt, and it refuses the whole request when one pair is longer than
    its context."""
    asked = _scores(respx_mock, {0: 0.9, 1: 0.1})

    VLLMReranker(SERVER, model="a-reranker", instruction="Find answers.").rerank("who owned the mill", ["The abbey owned it.", ""], deadline=Deadline(60))

    assert json.loads(asked.calls.last.request.content) == {
        "model": "a-reranker",
        "query": "who owned the mill",
        "documents": ["The abbey owned it.", ""],
        "instruction": "Find answers.",
        "max_tokens_per_query": 1024,
        "max_tokens_per_doc": 2048,
    }


def test_a_reply_out_of_order_with_a_gap_gives_each_candidate_its_own_score_and_the_unscored_one_the_lowest(respx_mock: respx.MockRouter) -> None:
    _scores(respx_mock, {2: 0.9, 0: 0.1})

    assert VLLMReranker(SERVER).rerank("q", ["a", "b", "c"], deadline=Deadline(60)) == [0.1, -1.0, 0.9]


def test_a_score_for_a_candidate_that_was_not_sent_is_refused(respx_mock: respx.MockRouter) -> None:
    _scores(respx_mock, {3: 0.9})

    with pytest.raises(ValueError, match="index 3 out of range for 3 candidates"):
        VLLMReranker(SERVER).rerank("q", ["a", "b", "c"], deadline=Deadline(60))


def test_no_candidates_are_no_scores_and_no_request(respx_mock: respx.MockRouter) -> None:
    assert VLLMReranker(SERVER).rerank("q", [], deadline=Deadline(60)) == []
    assert not respx_mock.calls
