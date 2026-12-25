# 0051. What Lance read of a source is shared by everyone who reads it, and nobody's authority is (2026-12-25)

**Status:** accepted, built. Source: the row #157, and what was measured for it (`docs/PERFORMANCE.md` § Many people at
once; pylance 15.0.0 where nothing else is named).

## Context

A Lance session holds two caches, of indexes and of metadata, and the store clients its opens were made with. The viewer,
search and the annotator gave each person a session of their own on each source, and divided the pod's memory among them:
with 64 people on each of two sources, 3.6 to 9.6 MiB each. The full-text index of ten million rows takes 83 MB. So the more people read a table, the
less anyone kept of it, and each read from the store what the person before them had just read.

They were kept apart for one reason: a session signs with the store client it holds, and a client is one person's vended
key. That is a question of how a client is found, not of who may see the bytes in a cache. Lance finds one by the id its
namespace client gives (`namespace_id()`) and the table.

Beside it, a request asked the catalog about the same table wherever it opened it, one question after another: 15 in a row
for a first search, 4 for a later one, at about 60 ms each on the development estate.

## Decision

- **One session a source a process**, shared by everyone who reads the source, and never by two sources. The room the
  pod's limit leaves is divided by the sources declared, which git states, not by how many people came.
- **Each open is made as the person, under an id of its own.** The id is random and names nobody
  (`workbench.lancekit.catalog.OpeningNamespace`). So each open signs with its own person's key, whatever is in the caches.
- **A credential is asked for by name at every open.** The catalog then refuses who may see a table and not read it. With
  none asked for it describes the table to them and vends nothing, and a read of that fails with nothing having said that
  they may not make it.
- **A request asks of a table once** (`workbench.lancekit.one_read`): is it still the same, may this person read it, what
  is its latest version, of all its tables at once. Nothing is remembered past the request. A first read asks three
  questions in a row, a later one asks one. Two reads ask one more: a first one pinned to a version that is no longer the
  latest, and the one that finds a source's listing a minute old.
- **An open serves everything one person reads of a table**: its facts, its rows and its searches. Search asks pylance,
  and LanceDB is no longer a dependency.
- **What is held open for people is bounded by weight** (256 MiB, by tables and columns), the longest unread let go first.

## What it rests on

- With one person's key revoked, another's first search of what the first had read took one request to the store, on the
  second's own key, where the first's took eleven.
- An id that is the person's (a digest of them, as was first decided) is not enough. Two opens by one person share a
  client then, and one made with a token that has expired is asked for the next key: both opens failed.
- Ids leave nothing behind: 1,500 opens added 0.3 to 0.5 MiB, and 300 opens on an S3 store held and let go six times stayed at
  54 MiB.
- A table dropped and made again in place with the same version numbers was read anew by everyone, on every kind of read.
- The same search through LanceDB and through pylance, 1,400 searches of each of eight corpora: the same rows in the same
  order wherever an index covers them. Over rows no index covers yet, rows of equal score may come in another order, and a
  score may differ in its last digit, as often as LanceDB differs from itself. Where such a tie falls at the last hit a leg
  keeps, a search of both legs then ranks other rows of the tie, its first hit among them.
- A cache holds up to 1.69 bytes resident for each byte of its ceiling (two sources, 100 to 170 MiB each); the room is
  divided by 7/4.

## Rejected

- **A cache shared between processes, or on disk.** #158, measured after this one.
- **Reusing an open between people**, on a check that both may read. The open holds a key, and the store would then see
  one person where another read.
- **Trusting a table's description for a few seconds**, to spare the later read its one round. A person refused would go on
  reading for as long, which is the one thing that may not get worse.

## What it costs

- **Whoever needs an index while it is loaded waits for that load**, at the speed of the store of the person it is loaded
  for: 23.8 s for a store that took 3 s a request. Each would have loaded it themselves before. If the load fails, only that
  person's read fails.
- **Who read a table can be guessed by timing it.** A first search that is fast says that somebody on this source searched
  the table before. It is told only to someone who may read the table, and names nobody.
- **A person whose right to read the rows is withdrawn, and who may still see the table, reads on until their key's
  renewal**, as before this decision (`docs/design/data-path.md` § 6): at most 840 s on 900 s keys. One who may no
  longer see it is refused at their next request, whatever is held for others.
- **More connections to the store**, since each open keeps its own: 6,378 from four copies while 100 people read, where one
  session a person made it 4,501.
