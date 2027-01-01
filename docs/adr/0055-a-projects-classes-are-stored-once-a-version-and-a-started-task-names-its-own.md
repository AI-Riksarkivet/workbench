# 0055. A project's classes are stored once a version, and a started task names its own (2027-01-01)

**Status:** accepted; changes how ADR 0006's ontology is kept, and what ADR 0036's state holds of it. Source: #174
(WB-252).

## Context

Every task held a copy of its project's whole ontology in its document, taken at send. A document is rewritten whole at
every event, so each save wrote the copy again; each page of a list read and parsed it once an item; and a change of the
classes rewrote every task nobody had started, in one transaction that held the project.

## Decision

- **A version of a project's classes is one row** of `ontologies`, named by a digest of its content and never changed: the
  request role may add one and read it, and holds no grant to change or remove it. Classes set back to what they were are
  the version they were.
- **A project names the version it has now; a task names one from the moment somebody starts it.** Until then it names
  none and is read with its project's, so a change of the classes reaches it with no write. What starting means is what it
  meant: claimed, held once, or drawn on. The database refuses a started task that names none.
- **On the wire and in the code a task still carries its classes.** The store puts them on as it reads, and holds the
  versions it has read, which cannot go stale: a version is its content.
- **The rows of an earlier release are carried over in place by the migration** (ADR 0042): each distinct copy becomes a
  version, a started task names the one it held, one nobody started names none, and the copies leave the documents. The
  database then refuses a document that carries classes, so a pod of the earlier release that still serves while the
  Job ends cannot write one back; its write fails, and is right again on the new pod.

## Considered and not taken

- **A number for a version.** It would need a lock to give out and a comparison to know whether the same classes were set
  again; the digest is both, and two releases that carry the same rows over name them alike.
- **Every task naming its version from send.** A change of the classes would then still write every task nobody started.

## Consequences

- Reading a project's tasks joins the project's row, by its key.
- A suggestion that loses its class when the classes change is still written on its own task, as it was.
- The suggestions and tasks of a release before this one cannot be read by that release once the migration ran.
