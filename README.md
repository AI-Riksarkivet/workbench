# workbench

Explore, search and annotate datasets, and label them together with models, as one browser app. The workbench reads any
Lance source a deployment declares: a Sjöbod lakehouse through its published doors and the credentials its catalog vends,
any lance-namespace implementation, or a bare Lance table. It runs with or without Sjöbod, and is never part of it.

- **explorer**: the viewer, search, and a dataset's views in the app
- **annotator**: projects, tasks, the labeling canvas, review and publish, with assist asking a model endpoint the deployment names (`docs/model-protocol.md`)

## What it looks like

Shot with `playwright-cli` on `make local` (the demo sources, sign-in off), at `c3b676b9`.

**The sources a deployment declares.** Every dataset of a lakehouse, a lance-namespace catalog or a bare Lance table, with
its tables, its rows and what it can show.

![The dataset list](docs/images/datasets.png)

**A dataset is one dock.** Results, the player and the dataset's views are panels arranged side by side. The atlas plots
the embeddings, drawn with WebGPU.

![A dataset's dock: results, player and atlas](docs/images/dataset-dock.png)

**Search, the page it found, and the knowledge graph.** A keyword search lists the chunk it matched; the player opens
its page; the Graph panel draws the dataset's entities.

![A search hit, its page in the player and the graph](docs/images/graph.png)

**The topic tree** of the same corpus, as a treemap; a topic chosen here filters the search.

![The topic tree](docs/images/tree.png)

**Audio and video.** A recording plays with its waveform, its spectrogram, its segments and a transcript that follows playback; a film
plays its frames over the same time strip.

![A recording with its waveform and transcript](docs/images/recording.png)

![A film in the player](docs/images/video.png)

**A project.** Items sent from a dataset land in a project, each with the one act open to the reader.

![A project's items](docs/images/project-items.png)

**A model over many items.** In the Label grid, select items and ask a model: each model is judged against the items'
classes, and one that takes words is asked once for the whole selection.

![Ask a model about the selected items](docs/images/label-grid-ask.png)

Each item gets the model's proposals, with the model, its version and its score, to keep or remove in bulk.

![The grid with each item's proposal](docs/images/label-grid-proposals.png)

**The labeling canvas.** A proposal is drawn on the page and must be kept or removed before the item is submitted.

![The labeling canvas with a model's proposal](docs/images/canvas.png)

## Working on it

The work is tracked as GitHub issues, in the order of the pinned "Workbench map" issue; the decisions are in
`docs/adr/`. Development: install [mise](https://mise.jdx.dev/installing-mise.html), which gets the tools at their
versions (`mise.toml`), then `make install`, then `make local` to run it on demo data, `make check` and `make test`.
Images are built with Dagger: `dagger call image --name=<stem>`. A new clone names Sjöbod's repository before its first
`make check`, as `export SJOBOD_CONTRACT_SOURCE := <a sjobod checkout's path, or its git URL>` in
`~/.config/workbench/local.mk` (`make check` compares the vendored contract with it, `docs/sjobod/PROVENANCE.md`); ask
the owner for Sjöbod's address.

Licensed under the Apache License 2.0 (`LICENSE`). Third-party code keeps its own licence and notice; `NOTICE` names
what the app ships under another licence (mediabunny, MPL-2.0).
