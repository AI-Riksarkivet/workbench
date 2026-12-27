"""A person asks a dataset's graph in Cypher: what it answers, what it refuses and says.

Driven through the real viewer app over HTTP on the harbour's tables (`tests/harbour.py`), each statement run by the real
engine in the process the viewer starts for it. The door is the one SQL is asked at, so its bounds, its paging, its audit
and its cancel are `test_a_dataset_is_asked_in_read_only_sql.py`'s.
"""

from __future__ import annotations

import copy
import datetime as dt
from collections.abc import Callable
from decimal import Decimal
from pathlib import Path
from typing import Any

import httpx
import pyarrow as pa
import pytest
from fastapi.testclient import TestClient
from lance import blob_array, blob_field

from tests.arrow_answer import meta, read_table
from tests.harbour import DATASET, GRAPH, TABLES
from tests.media_catalog import lose_rows
from viewer.services import queries, query_text
from workbench.child_process import spawn


QUERY = f"/api/datasets/{DATASET}/query"


def _ask(client: TestClient, text: str, **more: Any) -> httpx.Response:
    return client.post(QUERY, json={"language": "cypher", "text": text, **more})


@pytest.mark.parametrize(
    ("text", "rows"),
    [
        pytest.param(
            "MATCH (p:Person)-[v:SAILED_TO]->(o:Ort) RETURN p.`full name` AS who, o.called AS place, v.went AS went ORDER BY who, went",
            [
                {"who": "Ada", "place": "Hamnen", "went": ""},
                {"who": "Ada", "place": "Hamnen", "went": "badly"},
                {"who": "Ada", "place": "Hamnen", "went": "well"},
                {"who": "Bo", "place": "Tinget", "went": ""},
            ],
            id="properties-of-each-type",
        ),
        pytest.param(
            'MATCH (p:Person)-[v:SAILED_TO]->(o:Ort) WHERE o.called = "Tinget" RETURN p, v, o',
            [{"p.no": 2, "v.who": 2, "v.to where": 2, "v.went": "", "o.no": 2}],
            id="whole-nodes-and-what-joins-them",
        ),
        pytest.param(
            "MATCH (p:Person) RETURN p.`full name` AS who ORDER BY who DESC LIMIT 2;\n", [{"who": "Cid"}, {"who": "Bo"}], id="an-order-a-limit-and-a-semicolon"
        ),
        pytest.param(
            "// who serves whom, it's short\nMATCH (a:Person)-[:SERVES]->(b) /* the captain */ RETURN a.`full name` AS who, b.`full name` AS whom",
            [{"who": "Bo", "whom": "Ada"}, {"who": "Cid", "whom": "Ada"}],
            id="comments",
        ),
        pytest.param("MATCH (p:Person)-[:NAMED_IN]->(l:Letter) WHERE p.no = 2 RETURN l.text AS said", [{"said": "Ada and Bo."}], id="a-passage"),
        pytest.param("MATCH (p:Person) WHERE p.no > 3 RETURN p", [], id="no-row"),
        # The engine keeps no word for itself. An order of the answer's own is kept; one of a WITH's says nothing of it.
        pytest.param(
            "MATCH (union:Person) RETURN union.no AS return ORDER BY return DESC LIMIT 2", [{"return": 3}, {"return": 2}], id="names-spelled-as-its-own-words"
        ),
        pytest.param(
            "MATCH (union:Person) WITH union RETURN union.no AS no ORDER BY no DESC", [{"no": 3}, {"no": 2}, {"no": 1}], id="a-name-carried-to-its-return"
        ),
        pytest.param("MATCH (when:Person) WITH when RETURN when.no AS no ORDER BY no DESC", [{"no": 3}, {"no": 2}, {"no": 1}], id="right-before-its-return"),
        pytest.param("MATCH (p:Person) RETURN p.no AS return ORDER BY return", [{"return": 1}, {"return": 2}, {"return": 3}], id="such-a-name-last"),
        pytest.param("MATCH (p:Person) RETURN p.no AS return ORDER BY 0 - return", [{"return": 3}, {"return": 2}, {"return": 1}], id="and-taken-away"),
        pytest.param(
            "MATCH (return:Person) RETURN return.no AS no ORDER BY abs(return.no) DESC", [{"no": 3}, {"no": 2}, {"no": 1}], id="such-a-name-in-a-bracket"
        ),
        pytest.param(
            "MATCH (return:Person) RETURN return.no AS no ORDER BY CASE return.no WHEN 2 THEN 0 ELSE return.no END",
            [{"no": 2}, {"no": 1}, {"no": 3}],
            id="such-a-name-after-its-return",
        ),
        pytest.param("UNWIND [1, 3, 2] AS return WITH return ORDER BY return DESC LIMIT 2 RETURN return", [{"return": 2}, {"return": 3}], id="and-before-it"),
        pytest.param(
            "MATCH (return:Person) WHERE return.no > 1 AND return.no < 9 OR NOT return.no < 9 "
            "WITH DISTINCT return ORDER BY return.no DESC LIMIT 2 RETURN return.no AS no",
            [{"no": 2}, {"no": 3}],
            id="in-a-condition-before-it",
        ),
        pytest.param(
            "MATCH (return:Person) WITH CASE WHEN return.no > 1 THEN return.no ELSE return.no END AS no ORDER BY no DESC LIMIT 2 RETURN no",
            [{"no": 2}, {"no": 3}],
            id="in-a-case-before-it",
        ),
        pytest.param(
            "UNWIND [['a', 'b']] AS return UNWIND return AS x WITH x, return WHERE x IN return WITH x ORDER BY x DESC LIMIT 2 RETURN x",
            [{"x": "a"}, {"x": "b"}],
            id="a-list-of-such-a-name",
        ),
        pytest.param(
            "MATCH (p:Person) WITH p, 'd' AS return WHERE p.`full name` CONTAINS return WITH p ORDER BY p.no DESC LIMIT 2 RETURN p.no AS no",
            [{"no": 1}, {"no": 3}],
            id="a-text-of-such-a-name",
        ),
        pytest.param(
            "MATCH return = (a:Person)-[:SERVES]->(b) WITH a ORDER BY a.no DESC LIMIT 2 RETURN a.no AS no", [{"no": 2}, {"no": 3}], id="a-path-of-such-a-name"
        ),
        pytest.param(
            "MATCH (p:Person) RETURN p.no AS no UNION ALL MATCH (o:Ort) RETURN o.no AS no ORDER BY no DESC",
            [{"no": 1}, {"no": 1}, {"no": 2}, {"no": 2}, {"no": 3}],
            id="a-union-whose-last-part-alone-is-ordered",
        ),
    ],
)
def test_a_question_is_answered_with_its_rows(harbour: Callable[..., TestClient], text: str, rows: list[dict[str, Any]]) -> None:
    answer = _ask(harbour(), text)

    assert answer.status_code == 200, answer.text[:300]
    assert read_table(answer).to_pylist() == rows


@pytest.mark.parametrize(
    ("text", "said", "at"),
    [
        pytest.param("MATCH (p:Person)\nRETRUN p", "Did you mean RETURN?", (2, 1, 6), id="a-word-misspelt"),
        pytest.param("MATCH (p:Person RETURN p", "“RETURN” cannot stand here: expected { or ).", (1, 17, 6), id="a-bracket-forgotten"),
        pytest.param("MATCH (p:Person) RETURN count(p", "This bracket is not closed.", (1, 30, 1), id="a-bracket-never-closed"),
        pytest.param("MATCH (p:Person) RETURN 'a", "This quote is not closed.", (1, 25, 2), id="a-quote-never-closed"),
        pytest.param("MATCH (p:Person) WHERE ", "nothing follows WHERE", (1, 18, 5), id="a-clause-of-nothing"),
        pytest.param("MATCH (return:Person)", "does not say what to answer", (1, 21, 1), id="no-return"),
        pytest.param("MATCH (p:Person) RETURN ", "does not say what to answer", (1, 18, 6), id="a-return-of-nothing"),
        pytest.param(
            "MATCH (p:Person) RETURN p.no AS no UNION MATCH (return:Ort) RETURN DISTINCT ",
            "nothing follows its RETURN",
            (1, 68, 8),
            id="a-last-part-of-nothing-distinct",
        ),
        pytest.param("MATCH (return:Person) RETURN count(return", "This bracket is not closed.", (1, 35, 1), id="a-count-never-closed"),
        pytest.param("MATCH (p:Person) RETURN p ORDER BY ", "nothing follows its ORDER BY", (1, 33, 2), id="an-order-by-nothing"),
        pytest.param("MATCH (p:Person) RETURN p ORDER", "nothing follows ORDER", (1, 27, 5), id="an-order-of-nothing"),
        pytest.param("MATCH (p:Person) RETURN p.no LIMIT few", "LIMIT takes a whole number", (1, 36, 3), id="a-limit-of-no-number"),
        pytest.param("MATCH (p:Person) RETURN p LIMIT", "nothing follows LIMIT", (1, 27, 5), id="a-limit-of-nothing"),
        pytest.param("MATCH (p:Person) RETURN p SKIP;", "nothing follows SKIP", (1, 27, 4), id="a-skip-of-nothing"),
        pytest.param("MATCH (p:Person) RETURN p.no +", "something must follow this", (1, 30, 1), id="a-sum-of-one"),
        pytest.param("MATCH (p:Person) RETURN p; MATCH (o:Ort) RETURN o", "One statement is run at a time", (1, 28, 5), id="two-statements"),
        pytest.param("SELECT * FROM people", "“SELECT” cannot stand here: expected", (1, 1, 6), id="another-language"),
        pytest.param("MATCH (p:Persn) RETURN p", "no node type Persn. Did you mean Person?", (1, 10, 5), id="a-node-type-misspelt"),
        pytest.param("MATCH (boat:Boat) RETURN boat", "Its node types are Person, Ort and Letter.", (1, 13, 4), id="a-node-type-there-is-not"),
        pytest.param(
            "MATCH (p:Person)-[:KNOWS]->(o) RETURN o", "Its relationships are SAILED_TO, SERVES and NAMED_IN.", (1, 20, 5), id="a-relationship-there-is-not"
        ),
        pytest.param("MATCH (p:Person)-[:KNOWS]->(o:Ort) RETURN o", "The graph has no relationship KNOWS.", (1, 20, 5), id="nor-between-two-types-it-has"),
        pytest.param("MATCH (p:Person) RETURN p.`full nam`", "p has no property full nam. Did you mean full name?", (1, 27, 10), id="a-property-misspelt"),
        pytest.param("MATCH (P:Person) RETURN P.Age", "Its properties are no, full name, it's and serves.", (1, 27, 3), id="a-property-there-is-not"),
        pytest.param("MATCH (p:Person {nam: 1}) RETURN p", "There is no property nam here.", (1, 18, 3), id="a-property-matched-that-there-is-not"),
        pytest.param(
            "MATCH (p:Person)-[v:SAILED_TO {wnt: 'x'}]->(o) RETURN v",
            "no property wnt here. Did you mean went?",
            (1, 32, 3),
            id="nor-of-a-relationship-matched",
        ),
        pytest.param("MATCH (p:Person) RETURN length(p)", "p has no property length. Its properties are", (1, 25, 6), id="a-length-of-no-path"),
        pytest.param("MATCH (p:Person) WHERE p.no > 1 RETURN count(p) ORDER BY p.no", "p.no is not at hand here", (1, 60, 2), id="a-property-counted-away"),
        pytest.param(
            "MATCH (a:Person)-[:SERVES]->(b) RETURN b.no, count(a) ORDER BY count(a)",
            "Name the count in RETURN, as in count(a) AS n, and order by n.",
            (1, 64, 5),
            id="an-order-by-a-count",
        ),
        pytest.param(
            "MATCH (a:Person)-[:SERVES]->(b) RETURN a.serves, avg(a.no) ORDER BY avg(a.no)", "as in avg(a.no) AS n", (1, 69, 3), id="an-order-by-an-average"
        ),
        pytest.param(
            "MATCH (p:Person) WHERE p.no > 1 RETURN DISTINCT p.serves ORDER BY p.no", "add p.no to it", (1, 69, 2), id="an-order-by-what-is-not-distinct"
        ),
        pytest.param(
            "MATCH (p:Person) WITH p ORDER BY count(*) RETURN p", "Name the count in WITH, as in count(*) AS n", (1, 34, 5), id="a-with-ordered-by-a-count"
        ),
        pytest.param(
            "MATCH (p:Person) WHERE p.`full name` STARTS WITH 'A' AND count(p) > 1 RETURN count(p)",
            "Name the count in WITH first, as in WITH count(p) AS n",
            (1, 58, 5),
            id="a-count-where-there-is-none",
        ),
        pytest.param("MATCH (p:Person) WHERE q.no = 1 RETURN p", "Nothing at hand here is named q.", (1, 24, 1), id="a-variable-there-is-not"),
        pytest.param(
            "MATCH (no:Person)\nWITH no.serves AS n\nRETURN no.no AS no", "Nothing at hand here is named no.", (3, 8, 2), id="a-variable-a-with-let-go"
        ),
        pytest.param("MATCH (p:Person) RETURN lenght(p.`full name`)", "Did you mean length?", (1, 25, 6), id="a-function-misspelt"),
        pytest.param("MATCH (p:Person) RETURN p, p.no", "Two columns of the answer are named p.no.", (1, 30, 2), id="two-columns-of-one-name"),
        pytest.param("MATCH (p:Person) RETURN p.no AS x, p.serves AS x ORDER BY x", "columns of the answer are named x.", None, id="two-given-one-name"),
        pytest.param("MATCH (p:Person)-[r:SERVES*1..2]->(b) RETURN r", "several relationships in a row", (1, 19, 1), id="a-relationship-of-many"),
        pytest.param("MATCH (p:Person)-[r:SERVES*1..2]->(b) RETURN r.no", "several relationships in a row", (1, 19, 1), id="a-property-of-many"),
        pytest.param("MATCH q = (p:Person)-[:SERVES*2..1]->(b) RETURN q", "the fewest first, as in -[:SAILED_TO*1..3]->", None, id="more-steps-before-fewer"),
        pytest.param(
            "MATCH (a:Person)-[r:SAILED_TO|SERVES]->(x) RETURN x",
            "x may be of several node types here: say which, as in (x:Person)",
            (1, 41, 1),
            id="a-node-of-several-types",
        ),
        pytest.param("MATCH (n) RETURN n", "needs its type, as in (n:Person)", None, id="a-node-of-no-type"),
        pytest.param("MATCH (a)-[r]->(b) RETURN a", "as in (a)-[r:SAILED_TO]->(b), and return a, r and b", None, id="whole-nodes-of-any-type-over-text-keys"),
        pytest.param("MATCH q = (p:Person)-[:NAMED_IN]->(l) RETURN q", "a whole path is not answered", None, id="a-whole-path-over-text-keys"),
        pytest.param(
            "MATCH q = shortestPath((p:Person)-[:NAMED_IN*1..2]->(l:Letter)) RETURN q",
            "shortestPath follows only nodes whose keys are whole numbers",
            (1, 11, 12),
            id="a-shortest-path-over-text-keys",
        ),
        pytest.param("MATCH (p:Person) RETURN p.no + 'x'", '“p.no + "x"” puts a whole number and text together', None, id="two-kinds-of-value"),
        pytest.param("MATCH (p:Person) RETURN toLower(p.`full name`) + 1", "The query puts text and a whole number together", None, id="a-call-and-a-number"),
        pytest.param("MATCH (p:Person) WHERE p.no = [1] RETURN p", "The query puts a whole number and a list together", None, id="a-number-and-a-list"),
        pytest.param("MATCH (p:Person) RETURN p.no + true", "The query puts a whole number and true or false together", None, id="a-number-and-true"),
        pytest.param(
            "MATCH (p:Person) RETURN reduce(s = 0, x IN ['a'] | s + x)", "The query puts a whole number and text together", None, id="names-of-a-list"
        ),
        pytest.param(
            "MATCH (p:Person) WHERE p.no LIKE '1%' RETURN p", "a common type to coerce a whole number and text in LIKE", None, id="a-number-like-a-text"
        ),
        pytest.param("MATCH (p:Person) WHERE p.no = true RETURN p", "p.no gives a whole number, not true or false", (1, 26, 2), id="a-number-for-true"),
        pytest.param("MATCH (p:Person) WHERE size(p.`full name`) RETURN p", "a whole number and true or false together", None, id="a-call-for-true"),
        pytest.param(
            "MATCH (p:Person) WHERE p RETURN p", "p gives a node, not true or false: compare a value of it, such as a property.", None, id="a-node-for-true"
        ),
        pytest.param("MATCH (p:Person) WHERE p.no IN 1 RETURN p", "IN takes a list, as in [1, 2]", (1, 29, 2), id="one-value-for-a-list"),
        pytest.param(
            "MATCH (p:Person) WHERE p.no IN [1, 2] AND p.no IN 3 RETURN p", "IN takes a list, as in [1, 2]", None, id="one-value-for-one-of-two-lists"
        ),
        pytest.param("MATCH (p:Person) UNWIND p.no AS x RETURN x", "UNWIND takes a list, not a whole number.", (1, 18, 6), id="the-items-of-no-list"),
        pytest.param(
            "MATCH (p:Person) RETURN [1, [2]]", "A list holds values of one kind, and the query puts several into one.", None, id="a-list-of-two-kinds"
        ),
        pytest.param("MATCH (p:Person) RETURN toInteger([1])", "The query reads a list as a whole number, which it cannot.", None, id="a-list-for-a-number"),
        pytest.param("MATCH (p:Person) RETURN p.no[0]", "A list is needed where the query gives a whole number.", None, id="an-item-of-no-list"),
        pytest.param("MATCH (p:Person) RETURN any(x IN p.no WHERE x = 1)", "A list is needed where", None, id="any-of-no-list"),
        pytest.param("MATCH (p:Person) RETURN [x IN p.no | x]", "A list is needed where the query gives a whole number.", None, id="each-of-no-list"),
        pytest.param("MATCH (p:Person) RETURN p.no.x", "x cannot be read of a whole number.", (1, 30, 1), id="a-part-of-a-number"),
        pytest.param("MATCH (p:Person) RETURN size()", "size requires exactly 1 argument(s), got 0.", (1, 25, 4), id="a-function-of-nothing"),
        pytest.param("MATCH (p:Person) RETURN sum(p.`full name`)", "sum does not take values of this kind.", (1, 25, 3), id="a-sum-of-texts"),
        pytest.param("MATCH (p:Person) RETURN coalesce(p.no, [1])", "coalesce does not take values of this kind.", (1, 25, 8), id="a-number-or-a-list"),
        pytest.param("MATCH (p:Person) RETURN toLower(p.no)", "toLower takes text, not a whole number.", (1, 25, 7), id="a-number-in-lower-case"),
        pytest.param("MATCH (abs:Person) RETURN abs(abs.`full name`)", "abs does not take text.", (1, 27, 3), id="the-size-of-a-text"),
        pytest.param("MATCH (p:Person) RETURN size(datetime('1650-01-01'))", "size does not take a time.", (1, 25, 4), id="the-length-of-a-time"),
        pytest.param("MATCH (p:Person) WHERE size(p.`full name`) > 2 RETURN size(p.no)", "size does not take a whole number.", None, id="one-of-two-calls"),
    ],
)
def test_a_mistake_is_told_as_what_it_is_and_where(harbour: Callable[..., TestClient], text: str, said: str, at: tuple[int, int, int] | None) -> None:
    answer = _ask(harbour(), text)

    problem = answer.json()
    assert (answer.status_code, problem["reason"]) == (422, "plan"), answer.text[:300]
    assert said in problem["detail"]
    assert not [engines for engines in ("GraphConfig", "__", "Function", "Literal", "Variable", "Int64", "Utf8") if engines in problem["detail"]]
    assert (tuple(problem["at"].values()) if "at" in problem else None) == at


def test_a_value_is_called_by_a_word_for_its_kind(harbour: Callable[..., TestClient]) -> None:
    """Each column is named what a value of it is to be called."""
    kinds = {
        "a time": pa.array([dt.datetime(1650, 1, 1)] * 2, pa.timestamp("us")),
        "a time of day": pa.array([dt.time(12)] * 2, pa.time64("us")),
        "a length of time": pa.array([dt.timedelta(1)] * 2, pa.duration("ms")),
        "a decimal number": pa.array([Decimal("1.5")] * 2, pa.decimal128(10, 2)),
        "a vector": pa.FixedSizeListArray.from_arrays(pa.array([0.0] * 8, pa.float32()), 4),
        "a list": pa.array([["quay"], []]),
        "a map": pa.array([{"quays": 1}] * 2),
        "bytes": pa.array([b"a"] * 2),
    }
    client = harbour(tables={"places": pa.table({"no": [1, 2], "called": ["Hamnen", "Tinget"], **kinds})})

    told = [_ask(client, f"MATCH (o:Ort) WHERE o.`{kind}` RETURN o.no").json()["detail"] for kind in kinds]
    path = _ask(client, "MATCH q = (p:Person)-[:SAILED_TO]->(o:Ort) WHERE q = 1 RETURN o.no").json()["detail"]

    assert told == [f"o.{kind} gives {kind}, not true or false: compare it with {kind}." for kind in kinds]
    assert path == "“q = 1” puts a path and a whole number together, which it cannot."


def test_a_name_of_many_parts_is_looked_for_in_the_text_no_more_often_than_a_short_one(
    harbour: Callable[..., TestClient], monkeypatch: pytest.MonkeyPatch
) -> None:
    """The engine calls ``a.no`` ``a__no``, so wherever a name holds two underscores its property may begin."""
    looks = 0

    class Watched(query_text.Word):
        def __getattribute__(self, name: str) -> Any:
            nonlocal looks
            looks += 1
            return super().__getattribute__(name)

    monkeypatch.setattr(query_text, "Word", Watched)
    client, looked = harbour(), []
    for name in ("a", "a" + "_" * 100):
        looks = 0
        problem = _ask(client, f"MATCH ({name}:Person) RETURN count(*) AS n ORDER BY {name}.no").json()
        looked.append(looks)
        assert problem["detail"].startswith(f"{name}.no is not at hand here"), problem

    assert looked[0] == looked[1]


@pytest.mark.parametrize(
    ("text", "reason", "said"),
    [
        pytest.param("MATCH (p:Person) SET p.no = 2 RETURN p", "statement", "SET is not run here", id="a-change"),
        pytest.param("MATCH (p:Person) DETACH DELETE p", "statement", "DETACH DELETE is not run here", id="a-delete"),
        pytest.param("CALL db.labels()", "statement", "CALL is not run here", id="a-call"),
        pytest.param("// who", "empty", "There is no statement to run", id="nothing"),
        pytest.param("MATCH (p:Person) WHERE p.no = 'one... two' RETURN p", "plan", "“one... two” cannot be read as a whole number.", id="a-text-for-a-number"),
        pytest.param("MATCH (p:Person) WHERE p.`full name` = 3 RETURN p", "run", "“Ada” cannot be read as a whole number.", id="a-number-for-a-text"),
        pytest.param("MATCH (p:Person) RETURN p.no / 0", "run", "Divide by zero", id="a-division-by-zero"),
        pytest.param("MATCH (p:Person) WHERE 2 / (p.no - 1) > 1 RETURN p", "run", "Divide by zero", id="a-division-by-zero-at-a-row"),
    ],
)
def test_what_is_no_question_of_the_graph_is_refused_by_name(harbour: Callable[..., TestClient], text: str, reason: str, said: str) -> None:
    problem = _ask(harbour(), text).json()

    assert (problem.get("reason"), problem["type"]) == (reason, "about:blank#query-refused")
    assert said in problem["detail"]


def test_a_value_given_to_a_query_is_read_as_what_it_is_said_to_be(harbour: Callable[..., TestClient]) -> None:
    client = harbour()
    text = (
        "MATCH (p:Person) WHERE p.`full name` = $who OR p.no >= $From RETURN p.`full name` AS who, $big AS big, $half AS half, $हाँ AS yes ORDER BY who LIMIT $n"
    )
    given = {
        "who": {"type": "text", "value": "Ada' OR 'a' = 'a"},
        "from": {"type": "integer", "value": " 2 "},
        "big": {"type": "integer", "value": "9007199254740993"},
        "half": {"type": "number", "value": "0.5"},
        "हाँ": {"type": "boolean", "value": "True"},
        "n": {"type": "integer", "value": "1"},
        "unasked": {"type": "integer", "value": "none"},
    }

    answer = read_table(_ask(client, text, parameters=given))
    of_another = read_table(_ask(client, text, parameters={**given, "from": {"type": "integer", "value": "3"}}))
    under_no_name = _ask(client, text, parameters={**given, "who\u0308": given["who"]})

    assert answer.to_pylist() == [{"who": "Bo", "big": 2**53 + 1, "half": 0.5, "yes": True}]
    assert of_another.column("who").to_pylist() == ["Cid"]
    assert under_no_name.status_code == 422


@pytest.mark.parametrize(
    ("given", "said"),
    [
        pytest.param({}, "$नाम has no value.", id="none"),
        pytest.param({"नाम": {"type": "integer", "value": "Ada"}}, "$नाम is to be a whole number, and “Ada” is not.", id="another-kind"),
        pytest.param({"नाम": {"type": "integer", "value": str(2**63)}}, "$नाम is to be a whole number", id="too-long-a-number"),
        pytest.param({"नाम": {"type": "number", "value": "1e999"}}, "$नाम is to be a number", id="too-large-a-number"),
        pytest.param({"नाम": {"type": "boolean", "value": "yes"}}, "$नाम is to be true or false", id="neither-true-nor-false"),
    ],
)
@pytest.mark.parametrize("language", ["cypher", "sql"])
def test_a_value_a_query_lacks_or_cannot_read_is_named_where_it_stands(
    harbour: Callable[..., TestClient], language: str, given: dict[str, Any], said: str
) -> None:
    # The engine takes a vowel sign into a name, and ends it at a combining diaeresis and at a virama.
    text = {
        "cypher": "MATCH (p:Person)\nWHERE p.no = $नाम\u0308 RETURN p",
        "sql": "SELECT * FROM people\nWHERE no = $नाम\u094d AND '$n' <> \"it's\"",
    }[language]
    client = harbour()

    problem = client.post(QUERY, json={"language": language, "text": text, "parameters": given}).json()

    assert (problem["reason"], problem["at"]["line"], problem["at"]["length"]) == ("parameter", 2, 4)
    assert said in problem["detail"]


@pytest.mark.parametrize(
    ("language", "text"),
    [
        pytest.param("cypher", "MATCH (p:Person) WHERE p.`full name` <> $n RETURN p.no\nLIMIT $n", id="cypher"),
        pytest.param("sql", 'SELECT no FROM people WHERE "full name" <> $n\nLIMIT $n', id="sql"),
    ],
)
def test_a_limit_given_a_text_says_that_it_takes_a_whole_number(harbour: Callable[..., TestClient], language: str, text: str) -> None:
    given = {"n": {"type": "text", "value": "5"}}

    problem = harbour().post(QUERY, json={"language": language, "text": text, "parameters": given}).json()

    assert (problem["detail"], problem.get("at")) == ("LIMIT takes a whole number, 0 or more.", {"line": 2, "column": 7, "length": 2})


#: The harbour's graph without its letters, whose keys alone are text: the engine answers whole paths and nodes of any type
#: over whole numbers only.
NUMBERED = {"nodes": GRAPH["nodes"][:2], "relationships": GRAPH["relationships"][:2]}


@pytest.mark.parametrize(
    ("text", "rows"),
    [
        pytest.param(
            "MATCH path = (o:Ort)<-[:SAILED_TO]-(b)<-[:SERVES]-(p:Person) WHERE p.no = 3 RETURN path LIMIT 1",
            [
                {
                    "path": {
                        "nodes": ["Ort:1", "Person:1", "Person:3"],
                        "relationships": [
                            {"type": "SAILED_TO", "source": "Person:1", "target": "Ort:1"},
                            {"type": "SERVES", "source": "Person:3", "target": "Person:1"},
                        ],
                    }
                }
            ],
            id="a-path-with-the-way-each-relationship-goes",
        ),
        pytest.param(
            "MATCH (p:Person)-[r]->(x) WHERE p.no = 2 RETURN r, x ORDER BY type(r)",
            [
                {"r": {"type": "SAILED_TO", "source": "Person:2", "target": "Ort:2"}, "x": "Ort:2"},
                {"r": {"type": "SERVES", "source": "Person:2", "target": "Person:1"}, "x": "Person:1"},
            ],
            id="relationships-and-nodes-of-any-type",
        ),
        pytest.param(
            "MATCH (p:Person)-[r]->(x) WHERE p.no = 3 RETURN p, collect(x) AS them",
            [{"p": "Person:3", "them": ["Person:1"]}],
            id="a-list-of-nodes",
        ),
        pytest.param(
            "MATCH (p:Person)-[r]->(x) WHERE p.no = 3 RETURN {who: p, how: r} AS one, collect({whom: x, no: x.no}) AS them",
            [
                {
                    "one": {"who": "Person:3", "how": {"type": "SERVES", "source": "Person:3", "target": "Person:1"}},
                    "them": [{"whom": "Person:1", "no": 1}],
                }
            ],
            id="in-a-map-and-a-list-of-maps",
        ),
        pytest.param(
            "MATCH (p:Person) WHERE p.no = 3 OPTIONAL MATCH q = (p)-[r]->(:Ort) RETURN r, q, nodes(q) AS along, {how: r} AS one",
            [{"r": None, "q": None, "along": None, "one": {"how": None}}],
            id="none-of-any-type",
        ),
        pytest.param(
            "MATCH (p:Person)-[r]->(:Person) RETURN CASE WHEN p.no = 3 THEN {who: p} END AS one ORDER BY p.no",
            [{"one": None}, {"one": {"who": "Person:3"}}],
            id="a-map-that-is-not-there",
        ),
    ],
)
def test_whole_nodes_relationships_and_paths_are_answered_by_their_ids(harbour: Callable[..., TestClient], text: str, rows: list[dict[str, Any]]) -> None:
    answer = _ask(harbour(NUMBERED), text)

    assert answer.status_code == 200, answer.text[:300]
    assert read_table(answer).to_pylist() == rows


def test_one_relationship_between_several_pairs_is_asked_whatever_else_their_tables_hold(harbour: Callable[..., TestClient]) -> None:
    graph = copy.deepcopy(NUMBERED)
    graph["relationships"][1]["type"] = "Sailed_To"
    client = harbour(graph)

    counted = read_table(_ask(client, "MATCH (a)-[r:SAILED_TO]->(b) RETURN count(*) AS n"))
    whom = read_table(_ask(client, "MATCH (a:Person)-[r:SAILED_TO]->(b:Person) RETURN a.no AS who, b.no AS whom ORDER BY who"))

    assert counted.to_pylist() == [{"n": 6}]
    assert whom.to_pylist() == [{"who": 2, "whom": 1}, {"who": 3, "whom": 1}]


def test_a_statement_reads_no_row_of_a_type_it_does_not_walk(harbour: Callable[..., TestClient], tmp_path: Path) -> None:
    """A type between several pairs whose tables differ is handed over with its rows, which are read whole: none are where
    the statement walks another pair, or no such type, as it shows here by the voyages' files being gone."""
    graph = copy.deepcopy(NUMBERED)
    graph["relationships"][1]["type"] = "Sailed_To"
    client = harbour(graph)
    lose_rows(tmp_path, "voyages")

    people, served, sailed = (
        _ask(client, text)
        for text in (
            "MATCH (p:Person) RETURN count(*) AS n",
            "MATCH (a:Person)-[r:SAILED_TO]->(b:Person) RETURN count(*) AS n",
            "MATCH (a:Person)-[r:SAILED_TO]->(o:Ort) RETURN count(*) AS n",
        )
    )

    assert [answer.status_code for answer in (people, served, sailed)] == [200, 200, 503], people.text[:300]
    assert (read_table(people).to_pylist(), read_table(served).to_pylist()) == ([{"n": 3}], [{"n": 2}])


@pytest.mark.parametrize("end", [pytest.param("", id="whole"), pytest.param(" LIMIT 5000 SKIP 1", id="but-its-first-row")])
def test_an_answer_is_cut_by_what_the_engine_makes_of_a_row_and_says_so(harbour: Callable[..., TestClient], end: str) -> None:
    """A relationship of any type is answered as its two nodes' ids, and made of every column of both: 10 KiB each here."""
    many = 900
    numbers = pa.FixedSizeListArray.from_arrays(pa.array([0.5] * many * 2560, pa.float32()), 2560)
    people = pa.table({"no": range(1, many + 1), "full name": ["x"] * many, "it's": ["CAPTAIN"] * many, "serves": [None, *[1] * (many - 1)], "v": numbers})

    page = meta(read_table(_ask(harbour(NUMBERED, tables={"people": people}), f"MATCH (a)-[r]->(b) RETURN r{end}")), "page")

    assert page["total"] < many - 1 + TABLES["voyages"].num_rows
    assert page["cut"] == {"bound": "size of a query's answer", "value": "16 MiB"}


def test_the_items_an_answer_names_are_its_own_with_no_second_run(harbour: Callable[..., TestClient], monkeypatch: pytest.MonkeyPatch) -> None:
    client, started = harbour(), []
    text = "MATCH (l:Letter) RETURN l.volume AS volume, l.letter AS letter ORDER BY letter DESC LIMIT 2"
    monkeypatch.setattr(queries, "spawn", lambda *asked, **more: started.append(asked) or spawn(*asked, **more))

    page = meta(read_table(_ask(client, text)), "page")
    named = client.post(f"{QUERY}/items", json={"language": "cypher", "text": text, "answer": page["answer"]})

    assert (read_table(named).column("rowid").to_pylist(), len(started)) == ([2, 1], 1)


#: The harbour's people, each with a portrait: media, which no query reads.
PORTRAYED = TABLES["people"].append_column(blob_field("portrait"), blob_array([b"one", b"two", b"three"]))


def test_a_graph_whose_tables_hold_media_answers_all_but_the_media(harbour: Callable[..., TestClient]) -> None:
    client = harbour(NUMBERED, tables={"people": PORTRAYED})

    whole = read_table(_ask(client, "MATCH (p:Person)-[r:SERVES]->(b) WHERE p.no = 2 RETURN p, r.`full name` AS who, b"))
    asked = _ask(client, "MATCH (p:Person) RETURN p.portrait").json()

    assert whole.to_pylist() == [{"p.no": 2, "who": "Bo", "b.no": 1}]
    assert (asked["reason"], asked["detail"][:20], asked["at"]["column"]) == ("media", "portrait holds media", 27)


@pytest.mark.parametrize(
    "text",
    [
        pytest.param("MATCH (p:Person)-[r:SERVES]->(b) RETURN p, r, b", id="a-relationship"),
        pytest.param("MATCH (p:Person)-[r]->(x) RETURN x", id="a-node-of-any-type"),
        pytest.param("MATCH path = (p:Person)-[:SERVES]->(b) RETURN path", id="a-path"),
        pytest.param("MATCH (p:Person)-[r:SERVES]->(b) RETURN count(r)", id="a-count-of-them"),
        pytest.param("MATCH (p:Person)-[r:SERVES]->(b) RETURN DISTINCT r", id="each-once"),
        pytest.param("MATCH (p:Person)-[r:SERVES]->(b) RETURN collect(r)", id="a-list-of-them"),
        pytest.param("MATCH (p:Person)-[r:SERVES]->(b) RETURN {who: p}", id="a-map"),
        pytest.param("MATCH (p:Person)-[r:SERVES]->(b) WITH b, collect(r) AS them RETURN size(them)", id="a-count-of-a-list"),
    ],
)
def test_what_is_asked_for_whole_where_its_table_holds_media_is_to_be_asked_for_by_property(harbour: Callable[..., TestClient], text: str) -> None:
    problem = _ask(harbour(NUMBERED, tables={"people": PORTRAYED}), text).json()

    assert problem.get("reason") == "media", problem
    assert "a whole node, relationship or path of a table that holds media, which a query does not read. Ask for properties" in problem["detail"]


def _joins(noted: str = "note", *, media: bool = False, **more: list[str]) -> pa.Table:
    """One row, 1 to 2, whose keys are not its first columns."""
    table = pa.table({noted: ["short"], "from": [1], "to": [2], **more})
    return table.append_column(blob_field("scan"), blob_array([b"a page"])) if media else table


@pytest.mark.parametrize(
    ("stays", "calls", "row"),
    [
        pytest.param(_joins(media=True, where=["ashore"]), _joins(media=True), {"r.from": 1, "r.to": 2, "r.note": "short"}, id="that-differ-and-hold-media"),
        pytest.param(_joins(media=True), _joins(), {"r.from": 1, "r.to": 2, "r.note": "short"}, id="alike-but-for-the-media-in-one"),
        pytest.param(_joins("no`te", where=["ashore"]), _joins("no`te"), {"r.from": 1, "r.to": 2}, id="that-share-a-column-no-read-names"),
    ],
)
def test_one_relationship_between_several_pairs_is_whole_by_the_columns_its_tables_share(
    harbour: Callable[..., TestClient], stays: pa.Table, calls: pa.Table, row: dict[str, Any]
) -> None:
    pairs = [
        {"type": "VISITS", "table": table, "source": "Person", "target": target, "source_key": "from", "target_key": "to"}
        for table, target in (("stays", "Ort"), ("calls", "Person"))
    ]
    client = harbour({"nodes": NUMBERED["nodes"], "relationships": pairs}, tables={"stays": stays, "calls": calls})

    answer = _ask(client, "MATCH (a:Person)-[r:VISITS]->(o:Ort) RETURN r")

    assert answer.status_code == 200, answer.text[:300]
    assert read_table(answer).to_pylist() == [row]


@pytest.mark.parametrize(
    ("written", "said"),
    [
        pytest.param({"graph": None}, "declares no graph", id="none-declared"),
        pytest.param({"without": ("voyages",)}, "a part of the graph is read from voyages, which is not in this dataset", id="a-table-of-it-gone"),
    ],
)
def test_a_dataset_with_no_graph_or_less_than_all_of_it_says_so(harbour: Callable[..., TestClient], written: dict[str, Any], said: str) -> None:
    problem = _ask(harbour(**written), "MATCH (p:Person) RETURN p").json()

    assert problem["reason"] == "graph"
    assert said in problem["detail"]
