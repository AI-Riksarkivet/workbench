# rask's published contract, vendored

The workbench is a client of a rask lakehouse and reaches it only through what rask publishes:

- the catalog's HTTP doors, `catalog-openapi.json` (lineage is read at the catalog: a table's upstream, downstream and
  provenance, and the commit feed);
- the events it emits, `COMMIT-EVENTS.md`;
- what the catalog enforces on a write (who writes, the run rule and its `x-rask-*` headers, the reserved keys),
  `WRITE-GOVERNANCE.md`.

Data goes through stock `lance_namespace` and pylance on credentials the catalog vends.

These three files are copied unchanged from `AI-Riksarkivet/rask` at `dfbcf625e` (`docs/`, 2026-12-03), the commit the
development estate's lakehouse image (`lance-rest-catalog:dfbcf625e`, helm revision 183) is built from: rask on pylance
15.0.0, whose `version/create` takes a pylance-15 client's scalar index (manifest writer flag 2^18). Links inside
them that point at rask's own tree (`adr/`, `lance_docs/`) resolve in rask's repository, not here. Refresh them with:

```bash
for f in catalog-openapi.json COMMIT-EVENTS.md WRITE-GOVERNANCE.md; do
  git -C <rask checkout> show <sha>:docs/$f > docs/rask/$f
done
```

where `<sha>` is the commit the development estate's lakehouse image is built from (its `lance-rest-catalog` tag), so
the contract is the one the estate answers by. Then record the new sha here.
