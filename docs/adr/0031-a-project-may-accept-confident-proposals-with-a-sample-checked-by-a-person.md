# 0031. A project may accept confident proposals, with a sample checked by a person (2026-11-20)

**Status:** accepted; amends ADR 0019 for projects that switch it on. Source: the owner, 2026-11-20, in the grilling
session, asked whether proposals above a confidence threshold may be accepted automatically with a random share still
sent to a person, as a per-project setting that is off by default: "Yes".

## Context

ADR 0019 says an item with an unconfirmed proposal cannot be submitted, so every published label is a person's
judgement or a model's that a person kept. ADR 0026 leaves accepting without a reviewer to a later per-project setting.
The owner's reference ActiveLabelingSystem accepts above a threshold and sends a share (1% there) to a person.

## Decision

- A project may switch on automatic acceptance: a proposal at or above the project's threshold is accepted without a
  person, and a random share of those, at the project's sample rate, still goes to a person to check.
- It is off by default. The threshold and the sample rate are the project's settings and are shown.
- A label accepted this way is marked as accepted by a model, with the model version and its score, wherever the label
  is shown and in what is published.

## Consequences

- In a project with it on, a published label can be one no person looked at; a consumer can tell which from the mark.
- What the checked sample finds (how often a person disagreed) is shown per model version, or the setting cannot be
  trusted.
- A model's proposal is one the workbench asked the model for on the item: the assist door records each answered
  proposal under an id it issues, and a save that brings a row naming a model is admitted only under such an id, from
  the same model at the same version and score. A row a client only claims a model made is refused (422) rather than
  kept as a person's, since its claimed provenance is what would publish it as `model-auto`. A proposal that differs
  in any field a save can set from what the model answered is a proposal a person changed, and no acceptance takes it.
- An item is the model's to accept only with every proposal of each answer it holds: one the save left out or a person
  removed is a person's choice, and counts as removed.
- The acceptance is judged as a submit is, against the item's ontology; proposals it refuses leave the item with its
  holder, who is told why.
- Nobody checks their own item: whoever's save brought the proposals may not review it, as a submitter may not.
- A manager's reopen returns the item to people: its labels lose the model's mark and no check is owed; the acceptance
  stays on the item, closed, for the counts.
- On a consensus project each replica is its own item: each is accepted, drawn for a check and counted on its own.
- The counts start when this ships: proposals saved before then were never recorded and are not backfilled.
