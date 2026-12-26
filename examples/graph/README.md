# A graph of your own Lance tables

A small app that is not the workbench: it opens two Lance tables, one of nodes and one of the relationships between them,
draws the best connected nodes, and lets you add the neighbours of any and find the paths between two. It is made of
`@workbench/graph` (the graph in the browser) and [lance-csr](https://pypi.org/project/lance-csr/) (Python, answers Cypher over the
tables), and is there to be read and copied.

## Try it

You need [uv](https://docs.astral.sh/uv/), [bun](https://bun.sh), and a current Chrome or Edge on a machine with a GPU. From the
root of this repository:

```sh
bun --cwd=frontend install
bun --cwd=frontend/examples/graph run build
bash examples/graph/serve.sh /tmp/ships 8091
```

The last command writes a small graph of ships, harbours and the people who sailed into `/tmp/ships`, all of it made up,
then serves it: open <http://127.0.0.1:8091>. Press a node to read what it relates to, press it twice to add its neighbours,
and press it with the other mouse button for the rest. Ctrl+C stops the server.

## Your own tables

A folder with two tables, their columns named so:

| Table | Columns |
|---|---|
| `nodes.lance` | `id`, a whole number of its own for each; `name`; `type`, empty for none |
| `edges.lance` | `source` and `target`, the ids of its two ends; `type` (`WORKS_AT` is read as "works at"), empty for none; `description`, what it says, empty for nothing; `weight`, a whole number: how much it relates the two |

```sh
uv run --all-packages python -m examples.graph.app path/to/folder
```

The ids are whole numbers because lance-csr finds shortest paths over no other key. The tables are read as they were when
the server started: start it again after you write to them.

## What to change before others use it

Whoever reaches the server reads the tables: it listens on this machine alone and asks nobody who they are. Put your own
check of the caller before its doors, and your own open of the tables, as that caller, where `lance.dataset` stands.

## How it fits together

- `app.py`: the graph's doors, `/graph` (the nodes the page opens on), `/graph/near` (a node's neighbours) and `/graph/paths`,
  and the page. Each answers JSON in the columns the package draws.
- `seed.py`: the graph to try; `serve.sh` runs it, then `app.py`.
- `frontend/examples/graph/src/App.svelte`: the page. `src/server.ts` is all that knows of the doors: leave `expand` or
  `paths` out of its `source`, and the page offers no such thing.
- `frontend/packages/graph/README.md` says what the package takes and gives.
