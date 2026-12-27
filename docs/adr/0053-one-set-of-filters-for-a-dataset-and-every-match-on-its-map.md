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
- While a filter is on, what is selected on the map, from the legend or by a lasso, is what matches of it, and the
  legend, the footer, the results and "Send" count those. The gesture's own points are kept whole and the selection
  derived from them, so a filter removed gives back what it left out.
- A map drawn from another table than the items' is marked by the items' key columns, up to 4,194,304 different ones.
- A set of matches is whole or it is refused, by the bounds a plain table's filter has. Those bounds are one function,
  `workbench.lancekit.scans.judged`, which the viewer and search both call, each with a slot, a deadline and an end when
  nobody waits. One cut short would leave points
  dark that match, with nothing to tell them by.
- A search by several words finds the rows that hold any of them, best first. The map lights them all and Results lists
  the best, and both say so: "2,993 of 145,175 hold any of these words" and "The best 100 of 2,993".
- A search that ranks by closeness has no "every match". The map lights the results listed, and the footer says so.
- The columns offered are those whose filter stays within the bounds, the ones the description names first.
- An answer of Query that holds every column of the items' key names items, which are lit and listed as a selection: the
  items of the rows the page lists, with no second run. Only an answer of SQL that its bytes cut short is asked again, for
  those columns alone (`SELECT <keys> FROM (<statement>)`), and the rows the page held must then be the first of it (among
  it, where the statement states no order), or the query is refused as one that gives other rows each time. A view keeps
  the query; the address does not hold it.
- A selection of the graph's or a query's is a set as the matches are, so the filters narrow it by the same rule, and
  stay in the address, the view and the chips.
- A view its owner applies runs its query. One opened from a link does not: the statement is somebody else's, so the page
  opens with a chip saying it was not run, whose one press runs it. The filters apply meanwhile.
- A filter the viewer refuses is let go of, and one on a column the items lack is not used; the others stand. All that a
  link, a view or the viewer left out is said in one notice, each by the name the page gives its column.

Rejected: a bitmap over the map's own order (another answer for each way its points load); a list of keys (5,197,711
matches of 10,000,000 rows are 1.2 MiB as a set, and tens of MiB as keys); judging the filter in the browser over columns
it would have to load for every point.

## Consequences

- A filter holds one value. "Any of these" is a query: an operator of several values would change the
  filters every service reads.
- A search with a filter whose column has no index reads that column within the bounds, or is refused naming the bound.
  Search reserves a slot for it in its memory budget, which leaves a source's cache less: 484 MiB for 557 with two
  sources.
- An address or a saved search that names SQL or `topic=` is opened without it, and says so.
- Two filters of one column make its range, so a set holds at most 12 filters, a range counting as two.
