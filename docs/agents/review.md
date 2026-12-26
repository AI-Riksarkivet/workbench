# What a reviewer reports

Every review round of a row reads this: the Standards and the Spec reviewers alike, and a Fable round as much as any
other. Every finding a round reports is fixed, LOWs included (`issue-tracker.md`), so a finding that is not real is
code someone writes for nothing. These rules keep a finding real.

## The bar

Report a finding only when all of these hold:

- **You verified it.** You traced the path through the code or ran the test or the command that shows it. What you
  suspect and could not confirm goes under "Could not confirm", with where you looked, never as a finding.
- **This change introduced it, or spreads it.** A defect the change leaves as it was is not this row's finding; name
  it once under "Seen, not this change's", and the owner decides whether it becomes a row.
- **It can happen.** Name the input, the sequence or the state that triggers it. A state the model already rules out
  is not a finding: a type, a Pydantic model, the database's schema or a generated column, an admission check, a
  machine's transitions, or the chart's render refusals.
- **More code needs an observed failure.** A finding that asks for a guard, a wrapper, a retry, a fallback or defensive
  documentation names the failure it saw, not one it imagines.
- **One place enforces an invariant.** An invariant the schema, a generated column, a ruff or oxlint rule or the
  chart's checks already enforce is not asked for again as a runtime check.

## Tests

A test that cannot fail proves nothing, so every new or changed test's red check is shown, not described:

- **The builder's report pastes the red run's failing assertion line** for each new or changed test: the line the
  runner printed with the change reverted (or the line under test broken), on the assertion the test exists for.
- **A reviewer who has not seen that line runs the red check** (`testing-python`'s § The red check; one browser spec by
  `make app-e2e SPEC=… GREP=…`) and pastes the line it failed on. A red check reasoned through but not run is not
  confirmed: the test goes under "Could not confirm", said to be not run, with why.

## Claims about other tools

A finding that rests on how a tool outside this repository behaves cites where that is written: Lance and
lance-namespace from Sjöbod's `lance_docs` or a measurement on the installed pylance (as everywhere here), and every
other tool the same way, from its documentation, its source at the version `uv.lock`, `bun.lock` or the chart pins,
or a measurement. That holds for OpenFGA, Dex, PostgreSQL, Kubernetes, Helm, Dagger, Svelte, a browser and the rest. A
claim with none of those goes under "Could not confirm".

## Decisions already made

An ADR in `docs/adr/` on `main` is settled, and the change is read against it. A reviewer who thinks the change shows
that a decision no longer holds says so plainly, "this reopens ADR NNNN because …", and that goes to the owner as a
question, never into a fix. A change that departs from an ADR without saying so is a finding.

## After the fixes

The round's fixes are read once more against the four facts (`CLAUDE.md` § Engineering principles: GitOps, cloud
native, Lance-namespace/table-idiomatic, zero trust) before the gates, because a fix for one finding can break one of
them.
