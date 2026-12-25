"""Why the engine would not run a person's query, in words about what they wrote and with the place in it they are about.

lance-csr says it in its own terms: what its planner calls a column (``a__name``), the setting a developer would change
("Register it in your GraphConfig"), thirty names of what it would have taken. Each of its ways of refusing Cypher (0.20.0,
measured 2026-12-23) that a person's own mistake reaches is told here as that mistake; any other is repeated, less what it
is wrapped in, so one it says another way tomorrow is still told.
"""

from __future__ import annotations

import difflib
import re
from collections.abc import Callable, Iterable, Mapping
from itertools import pairwise
from typing import Final

from viewer.services.query_text import Language, QueryRefused, Word, find_name, named, place, returns, words
from workbench.lancekit.descriptor import GraphBinding


#: The most characters of the engine's own words an answer repeats.
MAX_WORDS: Final = 600
#: The most names a refusal lists of what could stand there instead.
_LISTED: Final = 6
#: The most characters of one value a refusal repeats.
_OF_A_VALUE: Final = 80

#: What the engine wraps its words in, the outermost first.
_WRAPPERS: Final = re.compile(
    r"^(?:(?:Query (?:planning|execution)|Graph configuration|SQL planning|SQL|Execution|External|Internal|Schema|Arrow|Cast|Parser|Compute|[A-Z ]+ clause) error: "
    r"|Failed to (?:collect|plan|build|apply|start|project|resolve)[^:]*: |Error during planning: |Semantic analysis failed:\s*"
    r"|(?:Optimizer rule '\w+' failed|type_coercion)\s*caused by\s*)+"
)
#: What a person calls the types a value may be of.
_KINDS: Final = {
    "Boolean": "true or false",
    "Timestamp": "a time",
    "Duration": "a length of time",
    "FixedSizeList": "a vector",
    "Node": "a node",
    "Relationship": "a relationship",
    "Path": "a path",
    **dict.fromkeys(("Date32", "Date64"), "a date"),
    **dict.fromkeys(("Time32", "Time64"), "a time of day"),
    **dict.fromkeys(("List", "LargeList"), "a list"),
    **dict.fromkeys(("Map", "Struct"), "a map"),
    **dict.fromkeys(("Binary", "LargeBinary", "FixedSizeBinary"), "bytes"),
    **dict.fromkeys(("Utf8", "LargeUtf8", "Utf8View", "String"), "text"),
    **dict.fromkeys((f"{of}{bits}" for of in ("Float", "Decimal") for bits in (16, 32, 64, 128, 256)), "a decimal number"),
    **dict.fromkeys((f"{sign}Int{bits}" for sign in ("", "U") for bits in (8, 16, 32, 64)), "a whole number"),
}
#: What the engine writes after a type: how wide it is, or of what.
_OF_WHAT: Final = r"(?:\(.*?\))?"
#: A type in a sentence of the engine's, told from a person's own word by the number or the bracket it ends in.
_TYPE: Final = re.compile(rf"\b({'|'.join(_KINDS)})(?:\((?:[^()]|\([^()]*\))*\)|(?<=\d)\b)")
#: A name as the engine repeats it, each part of it in quotes where it must be.
_NAME: Final = r"""((?:"[^"]*"|[^\s"])+?)"""
#: What is told of a ``LIMIT`` that is given anything else, in either language.
_COUNTED: Final = "{0} takes a whole number, 0 or more."
_CAST: Final = re.compile(rf"Cannot cast (?:string|value) '(.*)' to value of (\w+){_OF_WHAT} type", re.DOTALL)
#: Where the engine met a cell it could not take: in a filter, which Lance applies and says with a place in its own source, as
#: a text it was to read as something else, or in a function.
_AT_A_CELL: Final = re.compile(
    rf"Error applying filter expression to batch: (.*), \S+\.rs:\d+:\d+$|({_CAST.pattern})"
    r"|((?:Arrow error: (?:Parser|Compute) error|Execution error: Error parsing|External error: regex parse error).*)",
    re.DOTALL,
)


def engines_words(message: str) -> str:
    """The engine's words less what it wraps them in, and less DataFusion's asking its reader to report a fault to it."""
    return _WRAPPERS.sub("", message.strip()).partition("\nThis issue was likely caused by a bug in DataFusion")[0]


def said_plainly(message: str) -> str:
    """The engine's words as a sentence, at most :data:`MAX_WORDS` characters of them."""
    said = engines_words(message)
    if (cast := _CAST.search(said)) is not None:
        said = f"“{cast[1][:_OF_A_VALUE]}” cannot be read as {_kind(cast[2])}"
    line = re.sub(r"(?<!\.)\.\.(?=\s|$)", ".", " ".join(said.split()))[:MAX_WORDS]
    return f"{line[:1].upper()}{line[1:]}{'' if line.endswith(('.', '?', '…')) else '.'}"


def at_a_cell(message: str) -> str | None:
    """What a person is told where a cell stopped their statement (a division by zero, a text that is no number); ``None``
    where something else did."""
    found = _AT_A_CELL.search(message)
    return None if found is None else said_plainly(next(filter(None, found.groups())))


def _kind(engines: str) -> str:
    return _KINDS.get(engines, engines)


def _any_of(names: Iterable[str], last: str = "or") -> str:
    """``names`` as a sentence lists them."""
    *first, end = names
    return f"{', '.join(first)} {last} {end}" if first else end


def _did_you_mean(said: str, names: Iterable[str]) -> str:
    """The one of ``names`` nearest to ``said``, asked in a sentence to follow another; nothing where none is near."""
    held = {name.casefold(): name for name in names}
    near = difflib.get_close_matches(said.casefold(), held, n=1, cutoff=0.7)
    return f" Did you mean {held[near[0]]}?" if near else ""


def _near_or_all(said: str, names: Iterable[str], *, called: str) -> str:
    """The one of ``names`` nearest to ``said``, else the first of them, as a sentence that follows another."""
    held = list(dict.fromkeys(names))
    listed = f" {called} {_any_of(held[:_LISTED], 'and')}{', among others' if len(held) > _LISTED else ''}." if held else ""
    return _did_you_mean(said, held) or listed


def _offset(text: str, line: int, column: int) -> int:
    """Where the character at ``line`` and ``column``, both counted from 1, stands in ``text``: at most its end."""
    return min(len(text), sum(len(before) + 1 for before in text.split("\n")[: line - 1]) + column - 1)


#: What a person is told, and the words of theirs it may be about.
type _Told = tuple[str, list[Word]]


def _refused(text: str, told: _Told) -> QueryRefused:
    """The refusal of ``text``, marked where one word alone may be meant: the engine names no place for most of what it
    refuses, and a mark at a word beside the one at fault sends its reader to what is right."""
    said, meant = told
    return QueryRefused("plan", said, at=meant[0].at(text) if len(meant) == 1 else None)


# ── Cypher: each way it is refused, and what a person is told ─────────────────────────────────────────────────────────


#: The words of Cypher's that something must follow, which the engine refuses where nothing does.
_FOLLOWED: Final = frozenset({"MATCH", "OPTIONAL", "WHERE", "WITH", "AS", "UNWIND", "ORDER", "SKIP", "LIMIT", "UNION", "AND", "OR", "NOT", "IN"})
#: The engine's aggregates, as its refusal of a function there is not lists them.
_AGGREGATES: Final = frozenset({"COUNT", "SUM", "AVG", "MIN", "MAX", "COLLECT"})


def _first(said: list[Word], name: str) -> list[Word]:
    return named(said, name)[:1]


def _last(said: list[Word], name: str) -> list[Word]:
    """Where ``name`` stands past whatever let go of it."""
    return named(said, name)[-1:]


def _calls(said: list[Word], name: str) -> list[Word]:
    """Where the engine's function ``name`` is called: ``toUpper`` and ``toLower`` are its ``upper`` and ``lower``."""
    called = {word.start for word, after in pairwise(said) if after.text == "("}
    return [word for word in [*named(said, name), *named(said, f"to{name}")] if word.start in called]


def _columns(said: list[Word], name: str) -> list[Word]:
    """Where a column ``name`` of the answer may be made: asked for by that name, or given it."""
    return [*named(said, name), *named(said, f"AS {name}")]


def _first_type(said: list[Word], name: str) -> list[Word]:
    """Where a node or a relationship is first said to be a ``name``."""
    return [word for before, word in pairwise(said) if before.text in (":", "|") and word.text.casefold() == name.casefold()][:1]


def _syntax(found: re.Match[str], text: str, said: list[Word], graph: GraphBinding) -> _Told:
    start = _offset(text, int(found[1]), int(found[2]))
    before, rest = [word for word in said if word.start < start], [word for word in said if word.start >= start]
    if not rest:
        return _ended_too_soon(before, text)
    here, last = rest[0], before[-1] if before else None
    if last is not None and last.text == ";":
        return "One statement is run at a time, and another begins here.", [here]
    if last is not None and (last.is_("LIMIT") or last.is_("SKIP")):
        return f"{last.text.upper()} takes a whole number, or a value such as $n.", [here]
    if here.text.upper() in _FOLLOWED and all(word.text.upper() in _FOLLOWED | {";"} for word in rest):
        return f"The query ends too soon: nothing follows {here.text.upper()}.", [here]
    could = re.findall(r"'(.+?)'(?=,|\s|$)", found[3].rpartition(", found ")[0])
    if near := _did_you_mean(here.text, (one for one in could if one.isalpha())):
        return f"“{here.text}” cannot stand here.{near}", [here]
    few = 0 < len(could) <= _LISTED and "a name" not in found[3]
    return f"“{here.text}” cannot stand here{f': expected {_any_of(could)}' if few else ''}.", [here]


def _ended_too_soon(said: list[Word], text: str) -> _Told:
    """What the text's last words leave open."""
    last = said[-1]
    if last.kind in ("string", "name") and (last.end - last.start < 2 or text[last.end - 1] != text[last.start]):
        return "This quote is not closed.", [last]
    if last.depth > 0:
        opened = next(word for word in reversed(said) if word.kind == "mark" and word.text in "([{" and word.depth == last.depth)
        return "This bracket is not closed.", [opened]
    if last.text.upper() in _FOLLOWED:
        return f"The query ends too soon: nothing follows {last.text.upper()}.", [last]
    if returns(said):
        return "The query ends too soon: something must follow this.", [last]
    return "The query does not say what to answer: end it with RETURN and what to show.", [last]


def _no_node_type(found: re.Match[str], text: str, said: list[Word], graph: GraphBinding) -> _Told:
    listed = _near_or_all(found[1], (node.label for node in graph.nodes), called="Its node types are")
    return f"The graph has no node type {found[1]}.{listed}", _first_type(said, found[1])


def _no_relationship(name: str, said: list[Word], graph: GraphBinding) -> _Told:
    listed = _near_or_all(name, (r.type for r in graph.relationships), called="Its relationships are")
    return f"The graph has no relationship {name}.{listed}", _first_type(said, name)


def _no_way_to_its_type(found: re.Match[str], text: str, said: list[Word], graph: GraphBinding) -> _Told:
    """A node without a type, whose relationship has none either: the engine says so too of one whose relationship's type
    there is not, and nothing of the relationship."""
    known, inside = {r.type.casefold() for r in graph.relationships}, ""
    for before, word in pairwise(said):
        if before.kind == "mark" and before.text in "([{":
            inside = before.text
        if inside == "[" and before.text in (":", "|") and word.kind in ("word", "name") and word.text.casefold() not in known:
            return _no_relationship(word.text, said, graph)
    return f"A node that no relationship leads to needs its type, as in (n:{graph.nodes[0].label}).", []


def _aggregate(found: re.Match[str], text: str, said: list[Word], graph: GraphBinding) -> _Told | None:
    """A count, or another aggregate, outside the ``RETURN`` or the ``WITH`` that makes one."""
    made = clause = "RETURN"
    for before, word, after in zip(said, said[1:], said[2:], strict=False):
        if (word.is_("RETURN") or word.is_("WITH")) and not (before.is_("STARTS") or before.is_("ENDS")):
            made = clause = word.text.upper()
        elif word.is_("WHERE") or word.is_("ORDER") or word.is_("UNWIND"):
            clause = word.text.upper()
        elif clause != made and word.text.upper() in _AGGREGATES and after.text == "(":
            end = next(one.end for one in said if one.start > after.start and one.text == ")" and one.depth == word.depth)
            its_name = f"{text[word.start : end]} AS n"
            if clause == "ORDER":
                return f"Name the {word.text} in {made}, as in {its_name}, and order by n.", [word]
            return f"Name the {word.text} in WITH first, as in WITH {its_name}, and write n here.", [word]
    return None


def _no_property(found: re.Match[str], text: str, said: list[Word], graph: GraphBinding) -> _Told:
    """A name the engine holds nothing by where it is asked for; a property is ``p__name`` to it."""
    asked = found[1].replace('"', "")
    held = [name.replace('"', "") for name in re.findall(r"""(?:"[^"]*"|[^\s",])+""", (found[2] or "").removesuffix("."))]
    if re.search("property filters|relationship filter", found.string):
        its = [one.partition(".")[2] for one in held]
        return f"There is no property {asked} here.{_near_or_all(asked, its, called='The properties are')}", named(said, asked)
    names = {word.text.casefold() for word in said}
    for cut in re.finditer("(?<=.)(?:__|$)", asked):
        of, name = asked[: cut.start()], asked[cut.end() :]
        # A name may hold underscores of its own, and hold them thousands of times.
        if of.casefold() not in names:
            continue
        whole = f"{of}.{name}" if name else of
        if re.search(rf"\[\s*`?{re.escape(of)}`?\s*(?::[^\]{{]*)?\*", text, re.IGNORECASE):
            return f"{of} stands for several relationships in a row, which are not answered as one. Ask for the nodes they join.", _first(said, of)
        if name and (its := [one[cut.end() :] for one in held if one.startswith(asked[: cut.end()])]):
            near = _near_or_all(name, its, called="Its properties are")
            return f"{of} has no property {name}.{near}", _first(said, whole) or _calls(said, name)
        if gone := _last(said, whole):
            return f"{whole} is not at hand here: after WITH or a count, only what it names is.", gone
    return "What this asks for is not at hand where it asks: after WITH or a count, only what it names is.", []


def _no_function(found: re.Match[str], text: str, said: list[Word], graph: GraphBinding) -> _Told:
    functions = re.findall(r"[\w.]+", found[2].replace("Supported aggregate functions", ""))
    return f"There is no function {found[1]}.{_did_you_mean(found[1], functions)}", _calls(said, found[1])[:1]


def _no_count_of_rows(found: re.Match[str], text: str, said: list[Word], graph: GraphBinding) -> _Told | None:
    for before, word in pairwise(said):
        if (before.is_("LIMIT") or before.is_("SKIP")) and word.kind == "parameter" and word.text.casefold() == found[1].casefold():
            return _COUNTED.format(before.text.upper()), [word]
    return None


#: The ways the engine refuses a query of Cypher that only the query's own text tells apart, less what it wraps them in; one a
#: function answers ``None`` for is another's.
_READ: Final[tuple[tuple[str, Callable[[re.Match[str], str, list[Word], GraphBinding], _Told | None]], ...]] = (
    (r"Cypher syntax error at line (\d+), column (\d+): (.*)", _syntax),
    (r"Node label '(.+?)' doesn't exist", _no_node_type),
    (r"Relationship type '(.+?)' doesn't exist", lambda found, text, said, graph: _no_relationship(found[1], said, graph)),
    (r"A node pattern has no label", _no_way_to_its_type),
    (r"AggregateFunction\(|Failed to build sort", _aggregate),
    (rf"No field named {_NAME}\.(?:\s+|$)(?:Did you mean '.+?'\?\s*)?(?:Valid fields are (.*))?", _no_property),
    (r"Cypher function '(.+?)' is not implemented\. Supported scalar functions: (.*)", _no_function),
    (r"Pagination parameter \$(\S+) must be", _no_count_of_rows),
)
_NO_WHOLE_PATH: Final = (
    "With this graph’s keys a whole path is not answered, nor a whole node or relationship whose type is left open. Give the relationship a name "
    "and its type, as in (a)-[r:{relationship}]->(b), and return a, r and b."
)
#: What was put together, where the engine prints it as it is written and not as it holds it.
_WRITTEN: Final = r"Type mismatch in '((?:(?! \{|Literal\(|Variable\().)+)"
_TWO_KINDS: Final = r"(?:Type mismatch in .+': |comparison operation |arithmetic (?:expression|operation) )(?P<kind>\w+)\b.*? (?:and|[^\w\s]+) (?P<other>\w+)"
#: Every other way: what a person is told, in what was found (``kind`` and ``other`` name types of the engine's) and names of
#: the graph's own; the name it is about, which is ``called`` what the query writes there; and which of the words that name
#: stands for may be meant.
_SAID: Final[tuple[tuple[str, str, str, Callable[[list[Word], str], list[Word]]], ...]] = (
    (r"Invalid path length range", "A relationship says how many steps it takes with the fewest first, as in -[:{relationship}*1..3]->.", "", named),
    (r"Undefined variable: '(.+?)'", "Nothing at hand here is named {0}.", "{0}", _last),
    (r"whole node '(.+?)', whose label is", "{0} may be of several node types here: say which, as in ({0}:{node}), or ask for its properties.", "{0}", _first),
    (r"path node ID '.+?' has unsupported type", _NO_WHOLE_PATH, "", named),
    (r"(shortestPath) over the non-integer key", "{0} follows only nodes whose keys are whole numbers, and this graph’s are not.", "{0}", _calls),
    (
        r'position \d+ and "[^"]*? AS (.+?)" at position \d+ have the same',
        "Two columns of the answer are named {0}. Give one another name with AS.",
        "{0}",
        _columns,
    ),
    (r"DISTINCT, ORDER BY expressions (\w+?)__(.+) must", "After RETURN DISTINCT, order only by what it returns: add {0}.{1} to it.", "{0}.{1}", _last),
    (
        rf"{_WRITTEN} = Literal\(Boolean\(\w+\)\)': (?P<kind>Node|Relationship|Path)\b",
        "{0} gives {kind}, not true or false: compare a value of it, such as a property.",
        "{0}",
        named,
    ),
    (rf"{_WRITTEN} = Literal\(Boolean\(\w+\)\)': (?P<kind>\w+)", "{0} gives {kind}, not true or false: compare it with {kind}.", "{0}", named),
    (rf"{_WRITTEN}': (?P<kind>\w+)\b.*? and (?P<other>\w+)", "“{0}” puts {kind} and {other} together, which it cannot.", "", named),
    (_TWO_KINDS, "The query puts {kind} and {other} together, which it cannot.", "", named),
    (r"Failed to unify argument types of make_array", "A list holds values of one kind, and the query puts several into one.", "", named),
    (r"Function '(\w+)' (?:failed to match any signature|user-defined coercion failed)", "{called} does not take values of this kind.", "{0}", _calls),
    (r"Function '(\w+)' requires (?P<kind>\w+), but received (?P<other>\w+)", "{called} takes {kind}, not {other}.", "{0}", _calls),
    (rf"\b(\w+) does not accept (?P<kind>\w+){_OF_WHAT} for argument", "{called} does not take {kind}.", "{0}", _calls),
    (r"\b(\w+) requires ((?:exactly|at least|at most) [^.\n]+)", "{called} requires {1}.", "{0}", _calls),
    (rf"Unsupported CAST from (?P<kind>\w+){_OF_WHAT} to (?P<other>\w+)", "The query reads {kind} as {other}, which it cannot.", "", named),
    (r"unnest on invalid data type (?P<kind>\w+)", "UNWIND takes a list, not {kind}.", "UNWIND", named),
    (r"array_has does not support type", "IN takes a list, as in [1, 2]. For one value, write = in its place.", "IN", named),
    (
        r"(?:array_element does not support type|requires a list, got|'array_length' function: coercion from) (?P<kind>\w+)",
        "A list is needed where the query gives {kind}.",
        "",
        named,
    ),
    (r"can't read '\.(.+?)' of a (?P<kind>\w+) value", "{0} cannot be read of {kind}.", ".{0}", named),
)
_NO_READ: Final = re.compile(r"Unsupported Cypher feature: ([A-Z ]+) \(line (\d+), column (\d+)\)")


def _told(text: str, said: list[Word], message: str, graph: GraphBinding) -> _Told:
    """What a person is told where the engine refuses ``text``, whose words are ``said``, with ``message``."""
    for refused, tell in _READ:
        if (found := re.search(refused, message, re.DOTALL)) is not None and (told := tell(found, text, said, graph)) is not None:
            return told
    for refused, sentence, about, which in _SAID:
        if (found := re.search(refused, message)) is not None:
            its = {"node": graph.nodes[0].label, "relationship": graph.relationships[0].type if graph.relationships else "TYPE"}
            kinds = {name: _kind(of) for name, of in found.groupdict().items()}
            name = about.format(*found.groups()).replace('"', "")
            meant = which(said, name)
            return sentence.format(*found.groups(), **its, **kinds, called=meant[0].text if meant else name), meant
    # What follows is a list of the engine's own names for what it holds or of its functions' signatures, or a value as it
    # prints one to itself.
    plain = said_plainly(re.split(r"\s(?:Valid fields are|No function matches|\w+(?:\(\w+)? \{)", message)[0])
    in_words = _TYPE.sub(lambda of: _kind(of[1]), plain.replace("Unsupported Cypher feature: ", "Not run here: "))
    return re.sub(r"\b(\w+?)__(\w+)", r"\1.\2", in_words), []


def _cypher_refusal(text: str, message: str, graph: GraphBinding) -> QueryRefused:
    if (other := _NO_READ.search(message)) is not None:
        said = f"{other[1]} is not run here: a query reads the graph and changes nothing."
        return QueryRefused("statement", said, at=place(text, _offset(text, int(other[2]), int(other[3])), len(other[1])))
    return _refused(text, _told(text, words(text, Language.CYPHER), message, graph))


# ── SQL: the engine's own words, which are about the text already ─────────────────────────────────────────────────────

_PARSER: Final = re.compile(r'^(?:ParserError|TokenizerError)\("(.*)"\)$', re.DOTALL)
_PARSER_PLACE: Final = re.compile(r"\s*at Line: (\d+), Column: (\d+)")
#: The name the engine's planner did not find, in each of its ways of saying so.
_UNKNOWN: Final = re.compile(rf"(?:table '([^']+)' not found|No field named {_NAME}\.?(?:\s|$)|Invalid function '([^']+)')")
_NO_COUNT: Final = re.compile(r"Expected (LIMIT|OFFSET) to be an integer or null")


def _sql_refusal(text: str, message: str, unreadable: Mapping[str, str]) -> QueryRefused:
    said = engines_words(message).replace("datafusion.public.", "").replace("datafusion.", "")
    if (parser := _PARSER.match(said)) is not None:
        said = parser[1].replace('\\"', '"')
    at = None
    if (found := _PARSER_PLACE.search(said)) is not None:
        start = _offset(text, int(found[1]), int(found[2]))
        token = re.match(r"\w+|.", text[start:], re.DOTALL)
        at = place(text, start, len(token[0]) if token is not None else 1)
        said = _PARSER_PLACE.sub("", said)
    elif (unknown := _UNKNOWN.search(said)) is not None:
        name = next(group for group in unknown.groups() if group).replace('"', "")
        at = find_name(text, Language.SQL, name)
        if unknown[1] is not None and (held := next((table for table in unreadable if table.casefold() == name.casefold()), None)) is not None:
            return QueryRefused("table", f"Table {held} cannot be read: {unreadable[held]}.", at=at)
    elif (counted := _NO_COUNT.search(said)) is not None:
        given = [word for before, word in pairwise(words(text, Language.SQL)) if before.is_(counted[1])]
        return _refused(text, (_COUNTED.format(counted[1]), given))
    if said.startswith("RecursionLimitExceeded"):
        said = "The query is nested too deeply to be read"
    return QueryRefused("plan", said_plainly(said), at=at)


def plan_refusal(text: str, message: str, graph: GraphBinding | None, unreadable: Mapping[str, str]) -> QueryRefused:
    """The engine's refusal to plan ``text``, Cypher over ``graph`` or, without one, SQL, over a dataset whose tables
    ``unreadable`` cannot be read, each with why."""
    return _sql_refusal(text, message, unreadable) if graph is None else _cypher_refusal(text, message, graph)


__all__ = ["at_a_cell", "engines_words", "plan_refusal", "said_plainly"]
