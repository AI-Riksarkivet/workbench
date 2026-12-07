# syntax=docker/dockerfile:1.11
# The media image — the viewer and search services, built from the ROOT uv workspace (src-layout services
# installed as wheels; no PYTHONPATH, no raw source COPY in the final stage). The chart runs
# both from it with a different command (chart/templates/media.yaml):
#   viewer.main:app (:8101) · search.main:app (:8102)
# — under plain uvicorn: each app exports its own telemetry when `WORKBENCH_OTEL_ENABLED` is on, the SDK wired in process
# by the app factory (`workbench.otel`), so no launcher wraps the command.
# Build context = repo root:  scripts/dagger-image.sh --name media --tag media:dev

# ── builder: two-step uv sync against the ROOT uv.lock ───────────────────────
FROM ghcr.io/astral-sh/uv:python3.13-trixie-slim@sha256:7820aa74c8a3147ab13553c127432656969548971fbe350ba46a975b59dd42b2 AS builder

ENV UV_LINK_MODE=copy \
    UV_COMPILE_BYTECODE=1 \
    UV_PYTHON_DOWNLOADS=never \
    UV_PROJECT_ENVIRONMENT=/opt/venv \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app

# A TOOLCHAIN FOR THE ONE DEPENDENCY WITH NO ARM64 WHEEL. lance-graph (the viewer's graph door) publishes
# x86_64 wheels only, measured on PyPI 2026-10-13 for 0.5.0 to 0.5.4, so on an arm64 host uv builds it from
# its sdist. The crates' build scripts need a C/C++ compiler, cmake, protoc with its well-known types and the OpenSSL headers, and the
# sdist's Cargo.lock pins ethnum 1.5.2, which fails to compile on Rust 1.99 (E0512, measured 2026-10-13), so
# Rust is pinned rather than left for maturin to fetch at latest. Builder stage only: the final stage copies
# the venv and carries no toolchain, and the uv cache mount keeps the compiled wheel across builds.
ARG RUST_TOOLCHAIN=1.90.0
ENV RUSTUP_HOME=/opt/rustup CARGO_HOME=/opt/cargo PATH=/opt/cargo/bin:$PATH
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl gcc g++ libc6-dev make cmake pkg-config protobuf-compiler libprotobuf-dev libssl-dev \
    && rm -rf /var/lib/apt/lists/* \
    && curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain "$RUST_TOOLCHAIN"

# Step 1: third-party deps only, from the lockfile (--frozen tolerates the absent workspace
# source trees; --no-install-workspace skips the members themselves). Cached until pyproject/uv.lock change.
RUN --mount=type=cache,target=/root/.cache/uv \
    --mount=type=bind,source=uv.lock,target=uv.lock \
    --mount=type=bind,source=pyproject.toml,target=pyproject.toml \
    --mount=type=bind,source=packages,target=packages \
    --mount=type=bind,source=services,target=services \
    uv sync --frozen --no-dev --no-install-workspace --no-editable \
        --package viewer --package search

# Step 2: COPY real sources and install the workspace members as wheels (--no-editable →
# they land in site-packages; the final stage needs only the venv).
COPY pyproject.toml uv.lock ./
COPY packages packages
COPY services services
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --locked --no-dev --no-editable \
        --package viewer --package search

# Strip residual setuid/setgid bits before the venv leaves the builder.
RUN find / -xdev -perm /6000 -type f -exec chmod a-s {} + 2>/dev/null || true

# ── final: minimum runtime surface ───────────────────────────────────────────
FROM python:3.13-slim-trixie@sha256:c33f0bc4364a6881bed1ec0cc2665e6c53c87a43e774aaeab88e6f17af105e4f AS final

ARG BUILD_DATE
ARG VCS_REF
ARG VERSION
LABEL org.opencontainers.image.title="media" \
      org.opencontainers.image.description="The media viewer and search services, clients of the lakehouse; one image, per-container uvicorn commands" \
      org.opencontainers.image.source="https://github.com/AI-Riksarkivet/rask" \
      org.opencontainers.image.created="${BUILD_DATE}" \
      org.opencontainers.image.revision="${VCS_REF}" \
      org.opencontainers.image.version="${VERSION}"

# tini for correct PID 1 signal handling / zombie reaping. No `|| true` here — a failed apt/useradd
# MUST fail the build (else the image ships without tini and every container fails to start).
# hadolint ignore=DL3008  # Reason: tini has no stable version pin in apt on slim; pinning would break on next base image update.
RUN apt-get update \
    && apt-get install -y --no-install-recommends tini \
    && rm -rf /var/lib/apt/lists/* \
    && useradd -r -u 10001 --no-create-home --shell /usr/sbin/nologin app

ENV PATH="/opt/venv/bin:$PATH" \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

# THE ALLOCATOR GIVES BACK WHAT A HEAVY READ TOOK. pylance's Rust allocates with glibc's malloc, which keeps freed memory
# in per-thread arenas: measured 2026-12-07 on pylance 15.0.0, 75 pages of a 10,000,000-row table sorted by its text
# column left a process +1.2-1.4 GB (+2.2 GB peak, past the pod's 2048Mi limit, +2.1 GB after, with nothing set). Trimming
# and mmapping from 128 KiB return it: the same 75 pages (with the sort's own scan options and
# `workbench.media.memory.release_memory` after each) peaked +149 MB and settled +23 MB with eight arenas, +124 and +20
# with two. Eight, not two: two arenas halve what concurrent readers get through (full-text pages a second, 8 readers:
# 258 at eight, 138 at two, 278 with glibc's own limit of eight per core; 64 readers: 260, 138, 280), and eight bound the
# arenas whatever the node's core count. The thresholds, at eight arenas (sort peak and after; the atlas chunk list's
# repeat read; resident after 64 full-text readers): 128 KiB +149/+23 MB, 39-41 ms, 743 MB; 512 KiB +151/+23, 39-40 ms,
# 736 MB; 2 MiB +192/+27, 22-29 ms, 891 MB; glibc's default +356/+141 MB, past the sort's 256 MiB slot, 20-26 ms,
# 921 MB. 128 KiB holds the least once readers have come. Arrow allocates with mimalloc by default, which held +508 MB
# after two derived builds; on the system allocator under these settings a graph and a tree built at once peaked +405 MB
# and settled +63 MB.
ENV MALLOC_ARENA_MAX=8 \
    MALLOC_TRIM_THRESHOLD_=131072 \
    MALLOC_MMAP_THRESHOLD_=131072 \
    ARROW_DEFAULT_MEMORY_POOL=system

WORKDIR /srv
# The venv is root-owned and the app runs as 10001, so it is immutable to the account running it.
COPY --from=builder --link /opt/venv /opt/venv

# ── the import gate ──────────────────────────────────────────────────────────
# Import every module this image serves, against the venv the runtime stage ships. A missing
# DECLARED dependency is invisible to the workspace venv (a sibling member resolves it) and can
# only be seen here, where the deployable's own closure is the only one present. See the script.
COPY .docker/import-gate.py /tmp/import-gate.py
RUN --network=none /opt/venv/bin/python /tmp/import-gate.py viewer search workbench && rm /tmp/import-gate.py

# ── the demo seeder and the demo loader ──────────────────────────────────────
# The chart's demo Job (chart/templates/demo.yaml, off by default) fills its demo source's volume with
# scripts/seed_demo_corpus.py, which needs exactly this venv's closure: PyAV (the films), pylance,
# lancedb (the FTS indexes), numpy, pillow and workbench. Run once here, offline, into a scratch
# directory, so an image whose venv could not seed fails its build rather than its Job. The chart's
# demo loader Job (chart/templates/demo-lakehouse.yaml, off by default) runs scripts/load_demo_lakehouse.py
# as `python -m scripts.load_demo_lakehouse` from /opt/workbench, importing the seeder's definitions as
# `scripts.seed_demo_corpus`, so both keep the repository's layout here; its `--help` imports all of it. The
# development OpenFGA's issuer mirror (deploy/fixtures/openfga) runs scripts/issuer_mirror.py as
# `python -m scripts.issuer_mirror` from the same place; importing it proves its closure is here.
COPY --chmod=0444 scripts/seed_demo_corpus.py scripts/load_demo_lakehouse.py scripts/issuer_mirror.py /opt/workbench/scripts/
RUN --network=none /opt/venv/bin/python /opt/workbench/scripts/seed_demo_corpus.py --once /tmp/seed-gate && rm -rf /tmp/seed-gate \
    && cd /opt/workbench && /opt/venv/bin/python -m scripts.load_demo_lakehouse --help >/dev/null \
    && /opt/venv/bin/python -c "import scripts.issuer_mirror"

# Strip setuid/setgid bits from the whole shipped filesystem (base account tools passwd/chsh/... +
# anything in the venv) — no use in a container, residual privesc surface. Own RUN so its `|| true`
# (which only tolerates find matching nothing) cannot mask a real build failure above.
RUN find / -xdev -perm /6000 -type f -exec chmod a-s {} + || true

# NUMERIC USER (the `app` account is uid 10001) — k8s `runAsNonRoot: true` can only VERIFY non-root at
# admission when the image user is numeric; a name ("app") makes the kubelet reject the pod
# (CreateContainerConfigError). The chart's lance.securityContext relies on this.
USER 10001
EXPOSE 8101 8102

# Cheap socket-connect probe against the default CMD's port (avoids urllib's ssl/http.client
# cold-import cost). k8s owns real readiness via /readyz; this HEALTHCHECK is for a standalone run.
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=5 \
    CMD ["python", "-c", "import socket,sys; s=socket.socket(); s.settimeout(2); s.connect(('127.0.0.1',8101)); s.close()"]

ENTRYPOINT ["tini", "--"]
# No access log: it prints the path and query (a signed media URL's token, a search's words); the app writes one
# line per request naming its route's template instead.
CMD ["uvicorn", "viewer.main:app", "--host", "0.0.0.0", "--port", "8101", "--no-access-log"]
