# Domain docs

How the engineering skills consume this repository's domain documentation.

The workbench is **single-context**: one glossary, `GLOSSARY.md` at the repository root, and numbered ADRs in
`docs/adr/` (index and format in `docs/adr/README.md`). `docs/adr/` is the only decision log; it also holds the history
the comment rule in `CLAUDE.md` keeps out of code comments.

There is one glossary, and settled terms and decisions are written as `documentation-and-adrs` says, in the format
`docs/adr/README.md` gives.

**Run the define and plan skills from this repository** (`workflow.md`). They write `GLOSSARY.md`, ADRs and issues relative to
the session's working directory and its `git remote`, so a session opened in Sjöbod's checkout writes them into Sjöbod.

## Before exploring, read these

- **`GLOSSARY.md`** at the repository root.
- **`docs/adr/`**: the ADRs that touch the area you are about to work in. Each names its source (the owner's words and
  date where recorded).
- **`docs/sjobod/`**: Sjöbod's published contract, vendored (`docs/sjobod/PROVENANCE.md` names the Sjöbod commit). A claim about
  what Sjöbod does is settled there, never from memory; compare the pinned commit with Sjöbod's `origin/main` before work
  that touches Sjöbod.

If one of these is missing, proceed silently; terms and ADRs are written when they are settled.

## Judge every output by the four facts

Every design, option, spec, row, refactor proposal and review is held to the four facts in `CLAUDE.md` § Engineering
principles, GitOps first: **GitOps** (the release is what git declares, reconciled with no imperative step), **cloud
native**, **Lance-namespace/table-idiomatic** and **zero trust**. Name the fact each option meets or breaks; an option
that breaks one is offered only with that said.

## Use the glossary's vocabulary

When your output names a domain concept (in an issue title, a refactor proposal, a hypothesis, a test name), use the
term as `GLOSSARY.md` defines it, and do not drift to a word it lists under _Avoid_. Where the code still uses an avoided
word, that is a rename to propose, not a reason to use the word.

If the concept you need is not in the glossary, either you are inventing language the project does not use
(reconsider) or there is a real gap (propose the term to the owner).

## Flag ADR conflicts

If your output contradicts an ADR, say so explicitly rather than silently overriding it:

> _Contradicts ADR-0004 (work in progress in the annotator's Postgres), but worth reopening because…_

An ADR whose decision the owner made is reopened only by the owner.
