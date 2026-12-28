# lance-atlas

A Lance table's rows as points on a map, over any dataset your app opened: the list of chunks a page finds its points by,
each chunk, a sample to draw first where there are millions, and how a column is spread over a selection.

```python
import lance
from lance_atlas import Atlas, Channel, ChunkRef, Space

space = Space(x="umap_x", y="umap_y", document="film_id", label="title", channels=(Channel(name="genre", column="genre"),))
atlas = Atlas(lance.dataset("films.lance"), space)

atlas.manifest().body                       # Arrow IPC: one row per chunk (id, fragment, start, end, rows, bytes, box)
atlas.chunk(ChunkRef(id=…, fragment=0, start=0, end=32768)).body   # its points
atlas.at(version).sample().body             # `version` from the manifest's metadata
whole = atlas.distribution("minutes")       # counts over the table
atlas.distribution("minutes", rowids=selected, like=whole)   # the selection, in the same steps; of=1_200_000 where only some of it is sent
```

- **Your app opens the table and decides who may read it.** The library holds no credential, authorizes nothing, keeps
  nothing and speaks no HTTP; a chunk's id grants nothing. `examples/atlas/app.py` is a whole app around it.
- **What to keep.** A chunk by its id, for good, in the browser too; the manifest, the sample and a table's distribution by
  `atlas.version`. An app that keeps chunks asks `atlas.require_current(ref)` before it answers one from what it kept.
- **What it refuses.** `GoneError` (the rows changed, or the version is cleaned up: read the manifest again), `RangeError`
  and `SpaceError` (a column that is not there or cannot be what it is named as, or two keys or two channels of one name),
  all `AtlasError`.
- **A distribution is bounded and says so**: `read` of `rows`, `gone` (selected rows the table no longer holds) and `cut`,
  each bound that left rows out (`rows`, `bytes`, `seconds`). At most `SELECTED_ROWS` (65,536) selected rows are read: send no
  more, spread evenly over a larger selection, and say how many it holds as `of`. `whole` says that the column holds whole
  numbers, `least` and `greatest` the ends of the values read. A text counts by its first 200 characters, and 64 texts
  are decoded at once. Of a table of more than 2,097,152 rows, a text column is read at that many, in places spread evenly over
  it, and `cut` says `rows`. `check=` is called
  between the steps of the read: raise in it to end one nobody waits for. A `Distribution` is a
  Pydantic model, so a page can hand back the whole it drew as the `like` of its next selection.
- **The projection is yours.** `x` and `y` are columns the table holds. Write the table with `enable_stable_row_ids=True`, so a
  point's `rowid` stays its row's, and keep a zone map on `x` and on `y` where rows lie in spatial order
  (`create_scalar_index(column, "ZONEMAP")`): the manifest then says each chunk's box, and a page fetches only those in view.
- **Counting reads.** Hand `Atlas(..., reads=…)` a subclass of `Reads` to trace, count or bound what is read. How much a column of texts takes
  on disk is one of them (`bytes_on_disk`), a request for each of the table's data files: an app that keeps it answers from what it has.

## The wire

Every answer but a distribution is one Arrow IPC stream (`application/vnd.apache.arrow.stream`), its metadata texts.

**The manifest** is one row per chunk, in the table's scan order:

| Column | Type | |
|---|---|---|
| `id` | `utf8` | the chunk's id: a digest of its rows' files, deletions, range and columns, so it fixes its bytes |
| `fragment`, `start`, `end` | `uint32` | the Lance fragment, and the range of its live rows; an app takes them back with the id |
| `rows` | `uint32` | the rows it reads; one with no x or no y is no point, so its points are at most these |
| `group` | dictionary | `atlas:<space>` |
| `bytes` | `uint32` | what its body is expected to take before any compression, 40 bytes a row: for a bound on what is in flight |
| `min_x`, `min_y`, `max_x`, `max_y` | `float32` | the box its points lie in as drawn, null where the table keeps no zone map of both |

Metadata: `space`, `version` (what the sample and a distribution are asked at), `count` (the rows in all), and `whole` and
`detail`, the most points a page reads whole and the most it holds past that.

**A chunk** is one row per point:

| Column | Type | |
|---|---|---|
| `x`, `y` | `float16` or `float32` | the position, as the narrower where that moves no point by a pixel |
| each key, as `key:<its name>` | `int32`, wider where one is, or a dictionary of texts | |
| `rowid` | `int64` | Lance's row id, which a distribution over a selection takes |
| `doc` | `dictionary<int32, utf8>` | the document |
| `cluster` | `int32` | the group, -1 for none; only where the space has one |
| each channel, as `channel:<its name>` | `dictionary<int32, utf8>` | an empty text for none |

A key or a channel may so be called anything, `rowid` and `x` included. Each dictionary is the chunk's own. Metadata: `count`, `docFiles` (a JSON list, a label for each value of `doc`'s dictionary
in order), and the points' box as `min_x`, `min_y`, `max_x`, `max_y` where there is one.

**A sample** is a chunk with two more columns, `fragment` and `offset` (`uint32`): the point lies in the chunk of that fragment
whose range holds that offset. Its metadata's `rows` are the rows it was drawn from, and `each` how many of them a point stands
for, which a page weighs its counts by.
