# 0049. A person's SQL runs in a process of its own, over tables opened by their locations (2026-12-22)

**Status:** accepted, built. Source: the row WB-231 (#152), on what WB-230 (#151) measured
(`docs/PERFORMANCE.md` § Read-only SQL over a dataset's tables).

## Context

A person asks a dataset a question no panel offers. SQL is the language for it, and an engine that takes any SQL takes the
statement that needs all of a pod's memory, runs for an hour, writes a file, or names a table its asker may not read. The
viewer's process, where every other read runs, holds the most of any workbench workload: the token people's reads are
passed on with, its own lakehouse identity, a secret-store login. It serves everyone at once.

What was measured first:

- `LanceDataset.sql` runs `COPY ... TO '<path>'`: a read door over it writes files.
- lance-csr's `SqlEngine` reads a table opened through a namespace client whole into memory as it is built (3.1 GB for
  10,000,000 rows), and one opened by its URI not at all.
- No engine offered here bounds its own memory from Python, and stopping one from another thread crashed or hung it.
- DataFusion over Lance's table provider does not run on the installed releases.

## Decision

- **The engine is lance-csr's `SqlEngine`, over tables opened by their URIs**, each at the version the page reads, on the
  storage options the catalog vended to the asker's own open of it. It is the engine the knowledge graph already uses, so
  no image grows.
- **One statement, one process** (`viewer.services.query_process`), started as `derive` starts a decode, by the same code
  (`workbench.child_process`, posix_spawn, an environment written out whole). It is handed its job over a pipe: the
  statement, and for each table the statement names its location, version and credential. It holds none of the service's
  own. The viewer kills it at 336 MiB resident, 2 s past the engine's own 15 s, and when its asker leaves: **a kill is the
  one way a query is ended**, since it is the one that always ends it.
- **A statement is refused before it is planned unless it reads** (it begins with `SELECT`, `WITH`, `VALUES` or `FROM`).
  This is for the words of the refusal; what keeps a statement from writing or reading elsewhere is that the engine is
  given the dataset's tables and no catalog, no file reader and no store.
- **An answer is bounded and kept whole**: at most 10,000 rows and 16 MiB, one of the pod's kept answers, a page a slice
  of it. The process is held to one CPU and orders an answer that names no order by its columns, so another replica makes
  the same answer; every page names the answer it is of by a digest, and a page of another is refused.
- **It takes a derived build's slot**, whose 352 MiB the process (336) and its answer in the viewer (16) divide, so the
  pod's memory budget is unchanged.

## Rejected

- **In the viewer's own process, with the engine's timeout.** Memory is unbounded there, and one statement takes every
  person's reads with it.
- **A service of its own**, as `derive` is. It would hold people's vended credentials in one more place, over one more
  hop, for a parser of SQL that is not a parser of hostile binary files. The process is the boundary that is needed; it
  can move to a workload later behind the same door.
- **An address-space limit** (`RLIMIT_AS`), which bounds a decode in `derive`. Lance's runtime maps far more than it
  holds, so a limit near what it uses refuses every query. What is resident is watched instead, every 10 ms.
- **A pool of warm processes.** One process would serve two people's credentials in turn. A cold one costs about 0.2 s.
- **A parser of our own to decide what a statement may do.** It would be a second reading of SQL beside the engine's, and
  the two would differ somewhere.

## What it costs

- About 0.2 s before a query's first row on a disk, about 1.3 s on an object store.
- One query at a time in a pod with one slot, beside the derived views and the knowledge graph's cold build, which wait on
  the same slot; another is told to come back.
- One CPU: a query over a very large table meets the 15 s sooner than the machine would need.
- The process runs as the pod's user, so the files mounted in the pod are on a file system it could open. No statement
  makes the engine open a path (the suite tries), and a workload of its own would be the answer to an engine bug that did.
