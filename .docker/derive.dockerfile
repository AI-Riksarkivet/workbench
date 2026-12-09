# syntax=docker/dockerfile:1.11
# The derive image: the one service that parses stored media (ADR 0043), built from the ROOT uv workspace (src-layout
# service installed as a wheel; no PYTHONPATH, no raw source COPY in the final stage). The chart runs it as
# derive.main:app (:8103, chart/templates/derive.yaml). It holds no grant: the chart gives its pod no ServiceAccount
# token, no secret-store login, no database login and no lakehouse identity, and it reads a cell only on the link the
# viewer signed for it. Each decode runs in a process of its own (`python -m derive.decode`) under an address-space limit.
# Build context = repo root:  scripts/dagger-image.sh --name derive --tag derive:dev

# ── builder: two-step uv sync against the ROOT uv.lock ───────────────────────
FROM ghcr.io/astral-sh/uv:python3.13-trixie-slim@sha256:7820aa74c8a3147ab13553c127432656969548971fbe350ba46a975b59dd42b2 AS builder

ENV UV_LINK_MODE=copy \
    UV_COMPILE_BYTECODE=1 \
    UV_PYTHON_DOWNLOADS=never \
    UV_PROJECT_ENVIRONMENT=/opt/venv \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app

# Step 1: third-party deps only, from the lockfile. Every one has a wheel for both architectures (PyAV's carries its own
# FFmpeg), so no toolchain is installed.
RUN --mount=type=cache,target=/root/.cache/uv \
    --mount=type=bind,source=uv.lock,target=uv.lock \
    --mount=type=bind,source=pyproject.toml,target=pyproject.toml \
    --mount=type=bind,source=packages,target=packages \
    --mount=type=bind,source=services,target=services \
    uv sync --frozen --no-dev --no-install-workspace --no-editable --package derive

# Step 2: the workspace members as wheels.
COPY pyproject.toml uv.lock ./
COPY packages packages
COPY services services
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --locked --no-dev --no-editable --package derive

RUN find / -xdev -perm /6000 -type f -exec chmod a-s {} + 2>/dev/null || true

# ── final: minimum runtime surface ───────────────────────────────────────────
FROM python:3.13-slim-trixie@sha256:c33f0bc4364a6881bed1ec0cc2665e6c53c87a43e774aaeab88e6f17af105e4f AS final

ARG BUILD_DATE
ARG VCS_REF
ARG VERSION
LABEL org.opencontainers.image.title="derive" \
      org.opencontainers.image.description="Parses stored media for the viewer (a waveform), holding no grant" \
      org.opencontainers.image.source="https://github.com/AI-Riksarkivet/rask" \
      org.opencontainers.image.created="${BUILD_DATE}" \
      org.opencontainers.image.revision="${VCS_REF}" \
      org.opencontainers.image.version="${VERSION}"

# hadolint ignore=DL3008  # Reason: tini has no stable version pin in apt on slim; pinning would break on next base image update.
RUN apt-get update \
    && apt-get install -y --no-install-recommends tini \
    && rm -rf /var/lib/apt/lists/* \
    && useradd -r -u 10001 --no-create-home --shell /usr/sbin/nologin app

# A DECODE'S ADDRESS SPACE IS WHAT IT USES. Each decode runs under an address-space limit (`derive.decode`), which counts
# what a library reserves as much as what it touches: measured 2026-12-08 decoding an hour of 48 kHz stereo Opus, glibc's
# per-thread arenas and OpenBLAS's per-core buffers mapped 1,028 MiB for 110 MiB resident; with two arenas and one
# OpenBLAS thread, 267 MiB. The serving process sets the same for each decode it starts (`derive.decodes`), and this
# keeps it for the serving process too.
ENV PATH="/opt/venv/bin:$PATH" \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    MALLOC_ARENA_MAX=2 \
    OPENBLAS_NUM_THREADS=1

WORKDIR /srv
COPY --from=builder --link /opt/venv /opt/venv

# ── the import gate ──────────────────────────────────────────────────────────
# Import every module this image serves, and the decoder a decode's process loads, against the venv the runtime stage
# ships (see the script).
COPY .docker/import-gate.py /tmp/import-gate.py
RUN --network=none /opt/venv/bin/python /tmp/import-gate.py derive workbench av && rm /tmp/import-gate.py

RUN find / -xdev -perm /6000 -type f -exec chmod a-s {} + || true

USER 10001
EXPOSE 8103

HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=5 \
    CMD ["python", "-c", "import socket,sys; s=socket.socket(); s.settimeout(2); s.connect(('127.0.0.1',8103)); s.close()"]

ENTRYPOINT ["tini", "--"]
# No access log: a request's path names no credential here, but the app writes one line per request naming its route.
CMD ["uvicorn", "derive.main:app", "--host", "0.0.0.0", "--port", "8103", "--no-access-log"]
