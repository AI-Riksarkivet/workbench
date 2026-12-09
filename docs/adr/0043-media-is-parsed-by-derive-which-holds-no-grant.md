# 0043. Stored media is parsed by derive, which holds no grant (2026-12-08)

**Status:** accepted. Source: the row WB-162 (#82); the owner's answers on 2026-12-08 settled the clip door, the key
set, the demo image and the open choices below.

## Context

The viewer decoded a document's media in its own process to answer its waveform: PyAV (FFmpeg's demuxers and decoders
as a library) ran on bytes any writer of a table can put in a cell. The viewer's process holds the most of any
workbench workload: the person's token passed on to the lakehouse, its own lakehouse identity, a secret-store login
that signs media links and issues the descriptor reader's database login, and its OpenFGA identity. A demuxer or
decoder bug reachable from a crafted file would run with all of it. A decode's memory was the viewer's too: one large
or hostile file could take the pod's memory, and every person's reads with it.

The viewer also served `/media-clip`, a cut of a document's media re-encoded by the `ffmpeg` binary. The image never
carried that binary, so the door answered 503 in every deployment, and no client called it.

## Decision

- **One workload parses stored media: `derive`** (`services/derive`, `.docker/derive.dockerfile`,
  `chart/templates/derive.yaml`). The viewer's image carries neither PyAV nor `ffmpeg`, and its build fails if either
  is present (`.docker/import-gate.py --absent`). An import-linter contract forbids `av` in the viewer, search and the
  `workbench` library.
- **`derive` holds no grant.** Its pod mounts no ServiceAccount token (none automounted, none projected) and is given no
  secret-store, database, OpenFGA, lakehouse or telemetry identity. An import-linter contract forbids the modules that
  would open a table or ask those stores, and `scripts/mounted_credentials.py` fails `make chart-check` when its
  rendered pod holds any volume but scratch space, any such setting, or an automounted token.
- **The flow is browser → viewer → `derive` → the viewer's media door.** The viewer authorizes the person's read as
  every door does and opens the blob as the caller, so every location refusal happens before `derive` is asked. It then
  signs a link for that one cell, bound to the reader, table, version, row and column, valid for 180 s, and asks
  `POST /api/v1/peaks` on `derive` with it. `derive` reads the cell's bytes back through the viewer's signed media door
  on the link alone, by Range requests. A link reads one cell until it expires; the door refuses another cell's payload
  under the signature and an expired link, and `derive` answers that refusal as 403 with the door's reason. No new
  mechanism was added for this: the signed link already bound one cell and expired.
- **The viewer is the only caller.** It presents its pod's projected ServiceAccount token for `derive.audience`
  (`workbench-derive`, 600 s, rotated by the kubelet). `derive` verifies it on every request with the one verifier the
  workbench uses (`workbench.governed.oidc.OIDCVerifier`), against the key set the cluster's issuer publishes, and
  admits only the viewer's ServiceAccount. A token that is missing, for another audience or from another issuer is
  refused with 401, and another pod's token with 403. The key set is public material: on a platform it is read from
  the cluster's public issuer URL (a chart value). In development the k3s issuer answers only a bearer, so `derive`
  reads the key set through the development OpenFGA's issuer mirror, whose policy now admits `derive`. Holding no
  token, `derive` cannot fetch the key set from the API server itself. `derive` makes no outgoing call that needs an
  identity: the media door's permission is the link.
- **The network allows exactly that.** `derive`'s NetworkPolicy admits ingress from the viewer's pods alone, and allows
  egress only to the viewer's port, the key set's peers (`derive.callerIssuer.peers`/`ports`) and the cluster DNS's
  pods on port 53 (`derive.dns.to`, CoreDNS in `kube-system` by default). It is rendered whenever `derive` is, whatever
  `networkPolicy.enabled` says: the parser's confinement is part of `derive`, not an option of the release.
  `scripts/chart-refusals.sh` holds the rendered policy to exactly these rules. A second policy, on the viewer, admits
  `derive` to the viewer's port; it renders with the release's other policies, since alone it would shut the viewer
  to the Gateway.
- **One request, one cell, one decode, each in a process of its own.** A decode is `python -m derive.decode`, a child
  process under `RLIMIT_AS` (`derive.decodeMemoryBytes`, 512 MiB by default), which it sets before anything else.
  - The child is started by CPython's `subprocess` on posix_spawn, never by the event loop. uvicorn runs on uvloop
    where it is installed, and uvloop starts a subprocess by forking the serving process, which runs every at-fork
    hook a library registered in a copy of a multi-threaded process before the exec. posix_spawn runs none.
    `derive`'s suite runs it under uvicorn's own command line, with a hook of the suite's that marks any fork. An allocation past that fails inside the
  child as a `MemoryError`, and `derive` answers that request with 422: "decoding this media needs more than the N MiB
  one decode may map". The serving process, the other decodes and the viewer go on. A child that dies on a signal, or
  answers nothing, fails its own request the same way and names how it ended.
  - The child runs with one OpenBLAS thread and two malloc arenas, so its address space is close to what it uses.
    Measured 2026-12-08 on an hour of 48 kHz stereo Opus: with the defaults it mapped 1,028 MiB for 110 MiB resident;
    with these settings it mapped 267 MiB.
  - At most `derive.decodes` decodes (2) run at once; another is refused with 503 and Retry-After. A caller that leaves
    ends its decode, and a decode past 150 s is killed.
  - `derive` refuses to start unless 160 MiB for its serving process (98 MiB resident, measured) plus
    `decodes` × `decodeMemoryBytes` fits its container's memory limit (1280Mi). The kernel's OOM killer therefore
    never reaches it through a decode.
- **The person hears the door's refusal.** When the media door refuses `derive`'s link (expired while a decode waited
  for a slot, or the person no longer reads the cell), `derive` answers 403 with the door's reason and the viewer
  passes that on as 403. A refusal of the viewer's own token stays a 503: the person may read the cell.
- **The viewer keeps the answer.** `derive` returns the peaks as a bounded JSON model (`workbench.derived_media.Peaks`).
  The viewer validates it, builds the Arrow answer and keeps it in its one answer budget, so a document version's
  waveform is decoded once. A build that every caller has left cancels its call to `derive`. That closes the
  connection, and `derive` kills the child.
- **The clip door is deleted**: `viewer.services.clips`, `GET /media-clip` and its two tests. It never worked in an
  image, and nothing called it. A clip, if one is wanted again, is a `derive` door like the waveform.
- **The demo's seeder and loader move to an image of their own** (`.docker/demo.dockerfile`, `demo.image`). They encode
  the demo films with PyAV and write Lance tables. The media image must carry no parser. `derive`'s image is for
  `derive`'s serving and its decodes, and a tool that writes tables does not belong in it, though it installs pylance
  and lancedb (see Consequences). The demo image syncs `search` and `derive`
  (Pillow and lancedb from the first, PyAV from the second) and runs the seeder once at build, offline, as before. The
  development issuer mirror stays in the media image.

## Consequences

- A parser bug reachable from a stored file now reaches a process with no token, no login and no network beyond the
  viewer's media door, the key set and DNS. That process can read the one cell it was handed for 180 s.
- A waveform costs one extra hop on the cluster network, and the cell's bytes cross it twice (the viewer's media door
  to `derive`). A waveform is decoded once per document version and kept, so this is paid once.
- `derive`'s image still installs `pylance` and `lancedb`, through the `workbench` library's dependencies. It never
  imports them (the import contract holds that), but they are on its disk.
- `derive` exports no telemetry: the platform's OTLP gateway asks each exporter for a projected token, and `derive`
  holds none. Its logs go to stdout, where the platform's log shipper reads them.
- Two more images are built and pinned per commit (`workbench-derive`, `workbench-demo`).
