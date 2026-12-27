# 0053. A dataset has one set of filters, and its map lights every match (2026-12-27)

**Status:** accepted, built. Source: the owner, 2026-12-26, who asked how one filters a dataset ("is that done with a
query or rows and there filter or how does this work?") and said "sure" to one filter for the whole dataset, the Atlas
included.

## Context

A described dataset was narrowed by SQL typed into Results, which narrowed a search and nothing without one. A plain
table's rows were narrowed by typed filters. A topic was a parameter of its own. The map lit the results listed, which are
at most 100 of what matches, so it told nothing of where the matches lie; and what a query found never reached it.

## Decision

- A dataset has one set of filters: each a column, an operator its type offers and a value, never SQL
  (`workbench.lancekit.row_filters`). Results lists what meets them, with or without a search, and the Atlas lights it; a
  plain table's Rows and its Atlas share theirs the same way. A topic is the filter `topic is X`, met by a row that
  carries it at any layer. The address and a saved view hold them. SQL is written in Query.
- The map lights every match, not the results listed. The viewer answers the match as a set of row ids
  (`GET /api/atlas/matches`): a block for each 65,536 row ids that hold one, its rows as sorted 16-bit numbers or, where
  that is no longer, as a bit each. Each point asks the set about its own row id, so the answer is the same for a map
  that is whole, sampled or still arriving.
- A map drawn from another table than the items' is marked by the items' key columns, up to 4,194,304 different ones.
- A set of matches is whole or it is refused, by the bounds a plain table's filter has. One cut short would leave points
  dark that match, with nothing to tell them by.
- A search that ranks by closeness has no "every match". The map lights the results listed, and the footer says so.
- The columns offered are those whose filter stays within the bounds, the ones the description names first.
- An answer of Query that holds every column of the items' key names items, which are lit and listed as a selection. A
  view keeps the query and asks it again; the address does not hold it.

Rejected: a bitmap over the map's own order (another answer for each way its points load); a list of keys (5,197,711
matches of 10,000,000 rows are 1.2 MiB as a set, and tens of MiB as keys); judging the filter in the browser over columns
it would have to load for every point.

## Consequences

- A filter holds one value. "Any of these" is two reads or a query.
- A search with a filter whose column has no index reads that column: the bounds judge what is offered, not a link's
  search.
- An address or a saved search that names SQL or `topic=` is opened without it, and says so.
- Two filters of one column make its range, so a set holds at most 12 filters, a range counting as two.
