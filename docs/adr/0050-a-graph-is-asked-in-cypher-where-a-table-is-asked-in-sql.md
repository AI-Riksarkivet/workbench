# 0050. A graph is asked in Cypher where a table is asked in SQL (2026-12-23)

**Status:** accepted, built; extends 0049. Source: the rows WB-204 (#124) and WB-232 (#153), and what was measured for them
(`docs/PERFORMANCE.md` § A graph asked in Cypher).

## Context

The Graph panel had a console that ran Cypher in the viewer's own process, over the graph's tables as the viewer kept
them. It had a deadline and no bound on memory: one of the questions it offered itself, the entities found together most
often, takes some 600 MiB over the demo's graph of 3,000 entities, in a pod of 2 GiB that serves everyone. For it the pod
kept every table of a graph whole beside the numbers every other door answers from. Its answer was a table, though most of
what is asked of a graph is a part of the graph.

What was measured first, on lance-csr 0.20.0:

- `CypherEngine` takes a Lance table opened by its location, as `SqlEngine` does, and reads the columns and rows a
  statement needs. Over 1,000,000 entities and 5,000,000 relationships a question of one node type, or of what is found
  with one entity, takes 0.3 to 0.5 s and at most 224 MiB, its process included.
- It has no way to be stopped, its deadline is looked at only between its own steps, and it bounds no memory: what 0049
  found of `SqlEngine`.
- Of a node it answers the key alone, and says in the answer's own field metadata which node type the key is of; of a
  relationship, the keys of its two ends, and its type where one alone is possible.

## Decision

- **Cypher is asked through the door SQL is asked through** (`POST /api/datasets/{id}/query`, `language`), and runs as SQL
  does: one process a statement (`viewer.services.query_process`), handed the statement, its values and the graph's tables
  by location, on the credentials the asker's own opens were vended, killed at the same bounds, in the same build slot, its
  answer kept, paged and told apart by the same digest, refused with the same reasons and recorded on the same trail.
- **The graph is the one the dataset's description states** (`graph`): its labels, types and columns are the names a
  statement uses. Nothing is built in the source, and nothing is kept for it.
- **The pod keeps the graph's numbers and what its panels show, and no engine.** What an answer in Cypher draws is found
  there: the nodes it names, by their keys, and the relationships between them.
- **A value is bound, never written into a statement**: a `$name` with a type the asker gives it.
- **The questions the panel offers are written from the graph the description states**, by the app, and it opens on one
  that costs little on a graph of any size. A person's own are saved by name in a view, and travel with it.
- **An answer that names nodes is drawn beside its rows, in the Query panel**, and is the panels' one selection as any
  drawn graph is. The Graph panel shows the dataset's graph and holds no console.

## Rejected

- **In the viewer over the tables it keeps**, with a memory watch. What one statement holds cannot be told from what the
  process holds for everyone, and a kill would take everyone's reads.
- **An index of the graph kept beside its tables** (lance-csr can persist one). The workbench writes nothing to a source,
  and a question that starts from one node is answered without it.
- **Questions stated in the description.** A description says what the tables are; it is the pipeline's stamp or its
  describer's answer to roles. A list of questions there is one more thing to go stale beside the tables, and the ones
  written from the graph cannot name what is not in it.
- **A drawing made in the process.** It would have to read the names, the types and the directions the answer leaves out,
  from the tables, in a second query of ours; the pod holds them already.
- **A parser of Cypher of our own**, for errors in plain words. The engine's refusals a person's mistakes reach were
  listed by making them, and are told by that list (`viewer.services.query_refusals`); any other is told in its words.

## What it costs

- A process for every query: about 0.3 s and 175 MiB before it reads anything. The questions offered of the demo's graph
  take at most 211 MiB.
- A question that looks up the ends of every relationship of a large graph is refused at 336 MiB, by name, where the
  console would have run it: any 50 relationships hold 872 MiB among a million entities. It is asked
  of some nodes instead.
- One core, for an answer that is the same again: a relationship walked either way, or one of several types, is still a
  union of reads, whose order differs from run to run where nothing orders it. Its later pages are refused when they are
  of another answer.
- A relationship's type that joins several pairs of node types whose tables differ is read whole into the process, its
  keys and the columns those tables share, by every statement that walks such a pair, whatever it asks of it: the engine
  takes one type of several pairs only from tables alike. 1,500,000 of two keys and a note of 60 characters fit the 336
  MiB, 2,000,000 do not. A statement that walks none is given it with no rows.
- What lance-csr does not answer is not answered. Where a graph's keys are text, or unsigned numbers of 64 bits, that is a
  whole path, and a whole node or relationship whose type the pattern leaves open; where they are text, a shortest path
  too. The refusal says what to return instead.
- A graph on an object store the viewer reads on its pod's own identity is open to no query, as its tables are to none in
  SQL. The console answered over it, from the tables the viewer kept.
