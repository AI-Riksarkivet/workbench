# @workbench/arrow

What a page does with Arrow answers, for any app: it draws nothing and names no service.

- `store`: the page's one store. `store.admit(kind, address, version, bytes)` decodes an answer once and holds it within a
  budget of bytes; the same address at the same version is the same entry. An entry's rows are read by the column, and what
  is worked out of them is kept with it (`derive`).
- `chunks`: a large answer read in parts. A manifest lists them, a row a chunk (`chunksOf`), and a `ChunkReader` fetches
  those the view wants, a few bytes at a time, giving up those that left it. Say what the chunks are `of`: a chunk's id
  is unique only within that.
- `rows`: a row of an answer as plain values.
- `same-row`: whether a row is the one it was in the table before, for a hand that held it while another came.

It needs `apache-arrow`, a peer: the app has the one copy, and the workspace patches it (`patches/README.md`).
