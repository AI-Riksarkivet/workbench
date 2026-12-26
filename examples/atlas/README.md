# An atlas of your own Lance table

A small app that is not the workbench: it opens one Lance table, draws its rows as points on a map, and shows what is
selected of them as items and as statistics. It is made of two libraries of this repository, `lance_atlas` (Python, reads
the table) and `@workbench/atlas` (the map in the browser), and is there to be read and copied.

## Try it

You need [uv](https://docs.astral.sh/uv/), [bun](https://bun.sh), and a current Chrome or Edge on a machine with a GPU. From the
root of this repository:

```sh
bun --cwd=frontend install
bun --cwd=frontend/examples/atlas run build
bash examples/atlas/serve.sh /tmp/atlas 8090
```

The last command writes a table of a million points into `/tmp/atlas` the first time (some 20 MB), then serves it: open
<http://127.0.0.1:8090>. Drag round some points to select them; Escape clears the selection. Ctrl+C stops the server.

## Your own table

Any `.lance` table with two columns of numbers to place its rows by, and one that says what a row belongs to:

```sh
uv run --all-packages python -m examples.atlas.app films.lance \
	--x umap_x --y umap_y --document film_id --key scene \
	--channel genre --number minutes
```

| Option | What it names |
|---|---|
| `--x`, `--y` | where a row stands on the map |
| `--document` | what it belongs to; with each `--key`, what names it: no two rows may share them all |
| `--label` | the column a document is called by |
| `--cluster` | a column of whole numbers that groups the rows, below 0 for none |
| `--channel` | a category to colour by and to count; as often as you like |
| `--number` | a number whose spread a selection shows; as often as you like |
| `--pictures` | a second table with a PNG a document, in the columns `document` and `picture` |
| `--whole`, `--detail` | how many points a page reads whole, and how many it holds in detail of a larger table |

Only the columns named here are answered. Write the table with `enable_stable_row_ids=True` if it changes while people look
at it, or a selection's rows are no longer found after a compaction.

## What to change before others use it

Whoever reaches the server reads the table: it listens on this machine alone and asks nobody who they are. Put your own
check of the caller before its doors, and your own open of the table, as that caller, where `lance.dataset` stands.

## How it fits together

- `app.py`: the table's doors under `/atlas` (`points`, `points/<chunk>`, `sample`, `distribution`, `picture`) and the page.
- `seed.py`: the table of a million points; `serve.sh` runs it, then `app.py`.
- `frontend/examples/atlas/src/App.svelte`: the page, which is the package's map, gallery and statistics.
- `packages/lance-atlas/README.md` and `frontend/packages/atlas/README.md` say what each library takes and gives.
