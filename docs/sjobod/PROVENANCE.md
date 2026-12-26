# Sjöbod's published contract, vendored

The workbench is a client of a Sjöbod lakehouse and reaches it only through what Sjöbod publishes:

- the catalog's HTTP doors, `catalog-openapi.json` (lineage is read at the catalog: a table's upstream, downstream and
  provenance, and the commit feed);
- the events it emits, `COMMIT-EVENTS.md`;
- what the catalog enforces on a write (who writes, the run rule and its `x-sjobod-*` headers, the reserved keys),
  `WRITE-GOVERNANCE.md`.

Data goes through stock `lance_namespace` and pylance on credentials the catalog vends.

These three files are copied unchanged from Sjöbod's repository at `4e96ac3f9` (`docs/`, 2026-12-26), the first commit
installed under that name. `make dev-live-suite` passed (2 tests) against the build before it (`37731ebe6`), on a
throwaway cluster; no door the workbench uses differs between the two. It runs on pylance 15.0.0, whose
`version/create` takes a pylance-15 client's scalar index (manifest writer flag 2^18). There a request
that fails validation is answered 400 code 13 at every door (Sjöbod's ADR 0232), and a query parameter a door does not
declare is refused 400 code 13 by name; `table/describe` reads `version`, `tag`, `vend_credentials` and `branch` only
from its body, and `version/describe` its `version`. Links inside
them that point at Sjöbod's own tree (`adr/`, `lance_docs/`) resolve in Sjöbod's repository, not here.

## Checked against the lakehouse as it runs

The lakehouse keeps changing, so no version is pinned: every `make lint` (so `make check`) and `dagger call lint` runs
`scripts/sjobod_contract.py`, which compares these files with the lakehouse's current contract. It reads the development
estate's catalog when the cluster answers (kubectl's current context, the one `make deploy-dev` deploys with, named in
the output; the catalog's own `/openapi.json`, and the prose at the commit its image's tag names), and Sjöbod's `main`
otherwise, saying so and why: no cluster, a catalog that does not answer, or an image whose tag names no commit. Where
Sjöbod's repository is, git does not say: each checkout names it in `SJOBOD_CONTRACT_SOURCE`, a local checkout of Sjöbod (read
where it stands; its `main` is its `origin/main` as last fetched) or a git URL (fetched for the run), set in the host's
`~/.config/workbench/local.mk` (the Makefile's `HOST_SETTINGS`) and passed to `dagger call lint
--sjobod-contract-source=<git URL>`; CI passes its own server and owner's `sjobod`. Unset, the check fails naming it.
A run that can read neither fails (exit 2, "could not be read"), and so does a document it cannot read as a contract;
with no network `make check` and `dagger call lint` fail, and there is no switch to skip the check, so every gate run
compares. `dagger call lint` is never answered from Dagger's cache.

`used-doors.json` declares what the workbench uses: the doors it calls (method and path) and the terms it sends or reads
(the `x-sjobod-*` and `x-lance-*` headers, `sjobod.requires_run`). A used door that changed fails the check, compared at the
schema level (parameters, request body, responses, every `$ref` resolved, prose keys dropped); a section of a prose file
that changed and names a used term fails it too. Any other change is listed and passes. The suite's stand-in lakehouses
fail the test that sent them a request on a door, or with a context header, the file does not declare
(`tests/sjobod_doors.py`), so a call the workbench starts making fails the suite until it is declared here, and so
checked.

## Refreshing

```bash
make sjobod-contract-refresh
```

writes the current contract over these files (refused when what the catalog serves is not Sjöbod's `docs/` at its
image's commit) and then runs the live suite (`make dev-live-suite`) against that lakehouse. Record the new commit and
the helm revision here.
