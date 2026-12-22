# syntax=docker/dockerfile:1.11
# The demo image: the development demo's seeder and loader (chart/templates/demo.yaml, demo-lakehouse.yaml, both off by
# default), and nothing that serves. The seeder encodes the demo's films with PyAV, writes Lance tables and builds
# lancedb's full-text indexes, and draws its pages with Pillow; the loader sends the same definitions through a
# lakehouse's catalog doors on its pod's own token. Its closure is `search`'s (pylance, lancedb, Pillow, workbench) and
# `derive`'s (PyAV, numpy): neither the media image, which must carry no media parser (ADR 0043), nor derive's, which
# ships only what derive runs, is the place for a tool that writes tables.
# Build context = repo root:  scripts/dagger-image.sh --name demo --tag demo:dev

# ── builder: two-step uv sync against the ROOT uv.lock ───────────────────────
FROM ghcr.io/astral-sh/uv:python3.13-trixie-slim@sha256:7820aa74c8a3147ab13553c127432656969548971fbe350ba46a975b59dd42b2 AS builder

ENV UV_LINK_MODE=copy \
    UV_COMPILE_BYTECODE=1 \
    UV_PYTHON_DOWNLOADS=never \
    UV_PROJECT_ENVIRONMENT=/opt/venv \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app

RUN --mount=type=cache,target=/root/.cache/uv \
    --mount=type=bind,source=uv.lock,target=uv.lock \
    --mount=type=bind,source=pyproject.toml,target=pyproject.toml \
    --mount=type=bind,source=packages,target=packages \
    --mount=type=bind,source=services,target=services \
    uv sync --frozen --no-dev --no-install-workspace --no-editable --package search --package derive

COPY pyproject.toml uv.lock ./
COPY packages packages
COPY services services
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --locked --no-dev --no-editable --package search --package derive

RUN find / -xdev -perm /6000 -type f -exec chmod a-s {} + 2>/dev/null || true

# ── final ────────────────────────────────────────────────────────────────────
FROM python:3.13-slim-trixie@sha256:c33f0bc4364a6881bed1ec0cc2665e6c53c87a43e774aaeab88e6f17af105e4f AS final

ARG BUILD_DATE
ARG VCS_REF
ARG VERSION
LABEL org.opencontainers.image.title="demo" \
      org.opencontainers.image.description="The development demo's seeder and loader; serves nothing" \
      org.opencontainers.image.created="${BUILD_DATE}" \
      org.opencontainers.image.revision="${VCS_REF}" \
      org.opencontainers.image.version="${VERSION}"

# hadolint ignore=DL3008  # Reason: tini has no stable version pin in apt on slim; pinning would break on next base image update.
RUN apt-get update \
    && apt-get install -y --no-install-recommends tini \
    && rm -rf /var/lib/apt/lists/* \
    && useradd -r -u 10001 --no-create-home --shell /usr/sbin/nologin app

ENV PATH="/opt/venv/bin:$PATH" \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /srv
COPY --from=builder --link /opt/venv /opt/venv

# ── the seeder's and loader's gate ───────────────────────────────────────────
# The seeder runs once here, offline, into a scratch directory, so an image whose venv could not seed fails its build
# rather than its Job. The loader runs as `python -m scripts.load_demo_lakehouse` from /opt/workbench, importing the
# seeder's definitions as `scripts.seed_demo_corpus`, so both keep the repository's layout; its `--help` imports all of it.
COPY --chmod=0444 scripts/seed_demo_corpus.py scripts/load_demo_lakehouse.py /opt/workbench/scripts/
COPY --chmod=0444 scripts/demo_recordings/*.flac scripts/demo_recordings/recordings.json /opt/workbench/scripts/demo_recordings/
RUN --network=none /opt/venv/bin/python /opt/workbench/scripts/seed_demo_corpus.py --once /tmp/seed-gate && rm -rf /tmp/seed-gate \
    && cd /opt/workbench && /opt/venv/bin/python -m scripts.load_demo_lakehouse --help >/dev/null

RUN find / -xdev -perm /6000 -type f -exec chmod a-s {} + || true

USER 10001
ENTRYPOINT ["tini", "--"]
CMD ["python", "/opt/workbench/scripts/seed_demo_corpus.py", "--help"]
