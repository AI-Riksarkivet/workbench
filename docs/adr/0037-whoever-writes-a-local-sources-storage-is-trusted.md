# 0037. Whoever writes a local source's storage is trusted (2026-11-30)

**Status:** accepted. Source: the owner, 2026-11-30, in the session that closed #53. Asked "#55: record 'we trust
whoever writes local data' and close it with no code. Yes or no", among three questions, the owner answered "Yes to
all". Earlier the owner had asked "why wouldn't we do A", A being this option. No further reason was recorded.

## Context

#53 (WB-134) closed the read a table's CONTENTS could cause: a row naming any file on the reader's disk, or a bucket its
source never declared. Its third review showed what remains: Lance follows symbolic links when it opens a table's own
files (its manifest, data files and blob sidecars), so a writer with FILE access to a local source's storage can plant a
link and have the workbench read another file. pylance offers no switch to refuse links (measured on 13.0.0). The
options were to trust that writer, to refuse a table holding links when it is opened, to take the viewer's credentials
out of the reading process's reach, or to read untrusted data only from an object store or a lakehouse.

The tools the workbench is compared with read a person's local files in place by path, with no confinement (Lightly
Studio and FiftyOne, read from source in this session's study); whether either guards links was not checked.

## Decision

- A writer with file access to a local source's storage (a `tables` or `namespace` source on a claim or a directory, a
  `sjobod` directory stand-in) is trusted as the deployment's operator is. The workbench does not defend against a link
  planted among a table's own files.
- What a row names stays confined (#53): only under the source's declared locations, by a walk that follows no link
  below them; a table's registered storage bases are held to the same locations.

## Consequences

- `docs/DEPLOY.md` states the requirement ("Who may write a local source's storage"), and no code is added for #55.
- A deployment that lets someone it does not trust write a local source's volume is outside what the workbench
  confines; it reads such data from an object store or a lakehouse instead, where no link exists.
- Refusing a table that holds links at open, and moving the viewer's credentials out of the reading process, stay
  possible later; neither is planned.
