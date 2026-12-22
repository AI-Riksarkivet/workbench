#!/usr/bin/env bash
# The workbench's local stack: the viewer, search and annotator with sign-in off, reading local demo sources (one of each
# kind a deployment can declare), and the built app behind its Gateway stand-in (`frontend/app/edge.ts`), on one origin. Everything listens on the loopback only: with sign-in off, nothing beyond this machine may reach it. It prints
# the one URL to open; Ctrl-C stops every process it started, and if any of them stops on its own the rest are stopped and
# the script says which.
#
# `make local` first runs this with `check`, which refuses a port something already listens on before anything is
# installed or built (a build replaces the files a running stack serves), then installs, builds the app and runs this
# with SEED=1, which seeds the catalog (`scripts/seed_demo_corpus.py`) once the ports are known to be free: a seed
# rewrites the tables a running stack holds open. Run on its own it expects the app built
# (`bun --cwd=frontend/app run build`) and seeds only with SEED=1.
#
# The stack's root process records itself and its ports in PID_FILE (default: one file per EDGE_PORT,
# $TMPDIR/workbench-local-stack-<EDGE_PORT>.pid) and removes it when it ends; `stop` (`make local-stop`, with EDGE_PORT for
# a stack on another port) stops that process, never one the system has since given its PID to, and waits until the ports
# it recorded are free.
#
#   LOCAL_CATALOG       the root every demo source lives under (default: $TMPDIR/workbench-catalog): the declaration
#                       `scripts/local-sources.json` is copied there and names three sources beside it, one of each kind
#                       (a directory catalog standing in for a lakehouse, a lance-namespace directory catalog, a bare
#                       table), which SEED=1 writes (`scripts/seed_demo_corpus.py`)
#   LOCAL_SOURCES       the declaration copied there (default: `scripts/local-sources.json`); another names the same
#                       seeded directories otherwise (a demo read as a source marked annotatable beside an empty
#                       lakehouse stand-in, say), its relative paths read beside it
#   WORKBENCH_DEFAULT_DATASET  the dataset an item naming none is sent from (default: `lake~demo$corpus`)
#   EDGE_PORT           the origin the browser uses (default 8700); serve.ts listens on EDGE_PORT + 1000
#   VIEWER_PORT, SEARCH_PORT, ANNOTATOR_PORT   the services' own ports (8701, 8702, 8703)
#   DERIVE_PORT         derive's, which decodes the viewer's waveforms (default 8709; ADR 0043)
#   STATE_PORT          the pinned PostgreSQL `make postgres` exports (default 8705), holding the annotator's database
#                       (`annotator`)
#   MODEL_PORT          the stand-in model endpoint assist asks (default 8706; `annotator.model_endpoint.stand_in`)
#   STORE_PORT          the pinned OpenBao `make openbao` exports (default 8707), the secret store the viewer signs its
#                       media links in (`scripts/local_secret_store.py`), in memory: a restart refuses earlier links.
#                       It also binds STORE_PORT + 1, its cluster listener: a dev server takes the port after its API's
#                       and no dev flag names another (measured on OpenBao 2.2.0, `bao server -h`)
#   STATE_DIR           its data directory (default: the catalog directory's sibling `<catalog>-state`), kept between
#                       runs, so projects and tasks survive a restart of the stack
#
# Every port is checked before anything starts, the store's cluster port among them: one that something already listens
# on, or that two of the stack's own would take, is refused, by name.
#
# The person is anonymous and administers the one local organisation (`annotator.api.v1.endpoints.me`). No embedder
# runs: full-text search works, semantic search does not.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOOPBACK=127.0.0.1

# The services are mounted under /api (their own default is /api/v1), the base the edge rewrites each public prefix to.
export WORKBENCH_API_PREFIX="${WORKBENCH_API_PREFIX:-/api}"
# A local stack signs nobody in, and says so the one way the services accept (authentication is on by default).
export WORKBENCH_OIDC_ENABLED=false
export WORKBENCH_INSECURE_ALLOW_UNAUTHENTICATED=true
LOCAL_CATALOG="${LOCAL_CATALOG:-${TMPDIR:-/tmp}/workbench-catalog}"
export WORKBENCH_SOURCES_FILE="$LOCAL_CATALOG/sources.json"
export WORKBENCH_DEFAULT_DATASET="${WORKBENCH_DEFAULT_DATASET:-lake~demo\$corpus}"

EDGE_PORT="${EDGE_PORT:-8700}"
STATE_PORT="${STATE_PORT:-8705}"
STATE_DIR="${STATE_DIR:-$LOCAL_CATALOG-state}"
POSTGRES_TREE="${WORKBENCH_POSTGRES_DIR:-$ROOT/.localbin/postgres}"
VIEWER_PORT="${VIEWER_PORT:-8701}"
SEARCH_PORT="${SEARCH_PORT:-8702}"
ANNOTATOR_PORT="${ANNOTATOR_PORT:-8703}"
MODEL_PORT="${MODEL_PORT:-8706}"
STORE_PORT="${STORE_PORT:-8707}"
DERIVE_PORT="${DERIVE_PORT:-8709}"
APP_CONFIG="$ROOT/frontend/app/dev/config.json"
PID_FILE="${PID_FILE:-${TMPDIR:-/tmp}/workbench-local-stack-$EDGE_PORT.pid}"
PORTS=("edge:$EDGE_PORT" "app:$((EDGE_PORT + 1000))" "viewer:$VIEWER_PORT" "search:$SEARCH_PORT" \
  "annotator:$ANNOTATOR_PORT" "state:$STATE_PORT" "model:$MODEL_PORT" "store:$STORE_PORT" \
  "store's cluster listener:$((STORE_PORT + 1))" "derive:$DERIVE_PORT")

# When process $1 started, in clock ticks since boot, or nothing when there is none: one that has ended, and waits for its
# parent to read how, is none. With its PID it names one process for good: a PID alone is given out again.
started() {
  { sed -n 's/.*) //; /^Z/!p' "/proc/$1/stat" | cut -d ' ' -f 20; } 2>/dev/null || true
}

# The ports something already listens on, each with its name.
listening() {
  local named port
  for named in "${PORTS[@]}"; do
    port=${named#*:}
    if (exec 3<>"/dev/tcp/$LOOPBACK/$port") 2>/dev/null; then echo "$port (${named%%:*})"; fi
  done
}

# The stack's own ports two of its programs would take, each with both names.
shared() {
  local named port
  declare -A taken=()
  for named in "${PORTS[@]}"; do
    port=${named#*:}
    if [ -n "${taken[$port]:-}" ]; then echo "$port (${taken[$port]} and ${named%%:*})"; else taken[$port]=${named%%:*}; fi
  done
}

# A port two of the stack's programs would take stops the later one as it starts; a port something already answers on
# would serve another program's pages under this stack's URL: refuse either, by name.
refuse_busy_ports() {
  local clash busy choose
  choose="choose other ports (EDGE_PORT, VIEWER_PORT, SEARCH_PORT, ANNOTATOR_PORT, STATE_PORT, MODEL_PORT, STORE_PORT, which takes STORE_PORT + 1 too, DERIVE_PORT)"
  clash="$(shared | paste -sd ' ')"
  if [ -n "$clash" ]; then
    echo "not starting: the stack would take port $clash twice; $choose." >&2
    exit 1
  fi
  busy="$(listening | paste -sd ' ')"
  if [ -n "$busy" ]; then
    echo "not starting: something already listens on port $busy. Stop it (\`make local-stop EDGE_PORT=<its edge port>\` stops a local stack; 8700 when not given), or $choose." >&2
    exit 1
  fi
}

case "${1:-run}" in
  check)
    refuse_busy_ports
    exit 0
    ;;
  stop)
    if [ ! -s "$PID_FILE" ]; then
      echo "no local stack is recorded at $PID_FILE"
      exit 0
    fi
    { read -r pid since || true; mapfile -t PORTS; } < "$PID_FILE"
    if [ -z "$since" ] || [ "$(started "$pid")" != "$since" ]; then
      echo "the local stack recorded at $PID_FILE (pid $pid) is not running; forgetting it"
      rm -f "$PID_FILE"
      exit 0
    fi
    kill -TERM "$pid"
    for _ in $(seq 1 150); do
      if [ "$(started "$pid")" != "$since" ] && [ -z "$(listening)" ]; then
        echo "the local stack (pid $pid) stopped, and its ports are free"
        exit 0
      fi
      sleep 0.2
    done
    echo "the local stack (pid $pid) did not stop within 30 s; still listening: $(listening | paste -sd ' ')" >&2
    exit 1
    ;;
  run) ;;
  *)
    echo "usage: $0 [run|check|stop]" >&2
    exit 2
    ;;
esac

# Development credentials, in files as a deployment mounts them: the token the annotator presents to the stand-in model
# endpoint, which accepts any, so the dev one is a placeholder.
DEV_SECRETS="${TMPDIR:-/tmp}/workbench-dev-secrets"
mkdir -p "$DEV_SECRETS" && chmod 700 "$DEV_SECRETS"
[ -s "$DEV_SECRETS/model-endpoint-token" ] || (umask 077 && echo "dev-unverified" > "$DEV_SECRETS/model-endpoint-token")
# The model endpoint assist asks: the stand-in this stack runs, unless the environment names another.
export ANNOTATOR_MODEL_ENDPOINT_URL="${ANNOTATOR_MODEL_ENDPOINT_URL:-http://$LOOPBACK:$MODEL_PORT}"
export ANNOTATOR_MODEL_ENDPOINT_TOKEN_FILE="${ANNOTATOR_MODEL_ENDPOINT_TOKEN_FILE:-$DEV_SECRETS/model-endpoint-token}"


if [ ! -x "$POSTGRES_TREE/bin/postgres" ]; then
  echo "no PostgreSQL server at $POSTGRES_TREE: run \`make postgres\` (or \`make local\`)" >&2
  exit 1
fi
if [ ! -x "$ROOT/.localbin/bao" ] && ! command -v bao >/dev/null; then
  echo "no OpenBao at $ROOT/.localbin/bao: run \`make openbao\` (or \`make local\`)" >&2
  exit 1
fi
if [ ! -f "$ROOT/frontend/app/build/index.html" ]; then
  echo "the app is not built: run \`bun --cwd=frontend/app run build\` (or \`make local\`)" >&2
  exit 1
fi

refuse_busy_ports
mkdir -p "$LOCAL_CATALOG"
cp "${LOCAL_SOURCES:-$ROOT/scripts/local-sources.json}" "$LOCAL_CATALOG/sources.json"

# Each child in a process group of its own (job control), so stopping one stops its whole pipeline, and the terminal's
# Ctrl-C reaches this script, which stops them, and not the children directly.
set -m
declare -A NAMES=()

run() {  # run <name> <command...>
  local name=$1
  shift
  ( "$@" 2>&1 | sed -u "s/^/[$name] /" ) &
  NAMES[$!]=$name
}

# Stop every child's process group and wait until each is gone, so the ports are free when this returns: `wait` alone
# returns at once when a trap interrupted a `wait -n`.
stop() {
  set +m  # no job notices while the children end
  # The services first, the database they write to last: a service ending gracefully writes on its way out (the
  # annotator releases the publish leases its shutdown cut short), which a database already stopped refuses.
  stop_children services
  stop_children state
}

# stop_children services|state: signal those children's process groups and wait until each is gone (10 s, then KILL).
# PostgreSQL takes INT as a fast shutdown (sessions ended, a clean checkpoint); TERM would wait for every client.
stop_children() {
  local pid pids=()
  for pid in "${!NAMES[@]}"; do
    if [ "$1" = state ] && [ "${NAMES[$pid]}" = state ]; then
      kill -INT -- "-$pid" 2>/dev/null || true
      pids+=("$pid")
    elif [ "$1" = services ] && [ "${NAMES[$pid]}" != state ]; then
      kill -TERM -- "-$pid" 2>/dev/null || true
      pids+=("$pid")
    fi
  done
  for pid in "${pids[@]}"; do
    for _ in $(seq 1 50); do
      kill -0 -- "-$pid" 2>/dev/null || break
      sleep 0.2
    done
    kill -KILL -- "-$pid" 2>/dev/null || true
  done
}

trap 'echo; echo "stopping the local stack..."; trap - INT TERM; stop; exit 0' INT TERM
# The record goes with the stack, however it ends, unless another stack has written its own since.
trap '[ "$(head -n 1 "$PID_FILE" 2>/dev/null)" = "$$ $(started "$$")" ] && rm -f "$PID_FILE"' EXIT

{ echo "$$ $(started "$$")"; printf '%s\n' "${PORTS[@]}"; } > "$PID_FILE"

cd "$ROOT"

# The seeder is a child as the rest are, so a stack stopped while it writes stops it too.
if [ "${SEED:-}" = 1 ]; then
  run seed uv run --no-sync python scripts/seed_demo_corpus.py "$LOCAL_CATALOG"
  seeding=$!
  if ! wait "$seeding"; then
    echo "the demo data could not be written; not starting" >&2
    exit 1
  fi
  unset "NAMES[$seeding]"
fi

# The services' state: the pinned PostgreSQL on the loopback, trusting only the loopback, its data kept in STATE_DIR, with
# one database per service. Started first and waited for, since the annotator refuses to start without the database it
# names.
pg() { LD_LIBRARY_PATH="$POSTGRES_TREE/deps" "$POSTGRES_TREE/bin/$1" "${@:2}"; }
if [ ! -f "$STATE_DIR/PG_VERSION" ]; then
  mkdir -p "$STATE_DIR"
  pg initdb -D "$STATE_DIR" -U postgres --auth=trust --encoding=UTF8 --locale=C >/dev/null
fi
run state env LD_LIBRARY_PATH="$POSTGRES_TREE/deps" "$POSTGRES_TREE/bin/postgres" -D "$STATE_DIR" -p "$STATE_PORT" \
  -c listen_addresses="$LOOPBACK" -c unix_socket_directories=
for _ in $(seq 1 100); do
  pg pg_isready -q -h "$LOOPBACK" -p "$STATE_PORT" -U postgres && break
  sleep 0.1
done
if ! pg pg_isready -q -h "$LOOPBACK" -p "$STATE_PORT" -U postgres; then
  echo "the services' PostgreSQL did not start within 10 s; stopping" >&2
  trap - INT TERM
  stop
  exit 1
fi
for database in annotator; do
  if [ "$(pg psql -h "$LOOPBACK" -p "$STATE_PORT" -U postgres -tAc "SELECT 1 FROM pg_database WHERE datname = '$database'")" != 1 ]; then
    pg createdb -h "$LOOPBACK" -p "$STATE_PORT" -U postgres "$database"
  fi
done
# The role the viewer and search read the descriptors people set as (SELECT on that one table, which the migration
# grants), as the deployment's Postgres fixture makes it; the loopback trusts it, so it has no password. And the role the
# annotator's requests act as, which owns nothing and may create nothing.
if [ "$(pg psql -h "$LOOPBACK" -p "$STATE_PORT" -U postgres -tAc "SELECT 1 FROM pg_roles WHERE rolname = 'descriptor_reader'")" != 1 ]; then
  pg psql -q -h "$LOOPBACK" -p "$STATE_PORT" -U postgres -c "CREATE ROLE descriptor_reader LOGIN CONNECTION LIMIT 16"
fi
if [ "$(pg psql -h "$LOOPBACK" -p "$STATE_PORT" -U postgres -tAc "SELECT 1 FROM pg_roles WHERE rolname = 'annotator'")" != 1 ]; then
  pg psql -q -h "$LOOPBACK" -p "$STATE_PORT" -U postgres -c "CREATE ROLE annotator NOLOGIN"
fi
# A temporary table is an object its creator owns, so no role but the schema's owner may make one, as the fixture has it.
pg psql -q -h "$LOOPBACK" -p "$STATE_PORT" -U postgres -c "REVOKE TEMPORARY ON DATABASE annotator FROM PUBLIC"
export ANNOTATOR_STATE_HOST="$LOOPBACK" ANNOTATOR_STATE_PORT="$STATE_PORT" ANNOTATOR_STATE_DATABASE=annotator \
  ANNOTATOR_STATE_USER=postgres ANNOTATOR_STATE_SSLMODE=disable
# The release's migration, as a release runs it before its pods start: here as the loopback superuser, the local
# database's administrator, which owns the schema; the annotator then acts as `annotator`.
if ! ANNOTATOR_MIGRATE_REQUEST_ROLE=annotator ANNOTATOR_STATE_DESCRIPTOR_READER=descriptor_reader uv run --no-sync python -m annotator.state.migrate; then
  echo "the annotator's schema could not be migrated; stopping" >&2
  trap - INT TERM
  stop
  exit 1
fi
export ANNOTATOR_STATE_ROLE=annotator
export WORKBENCH_DESCRIPTORS_HOST="$LOOPBACK" WORKBENCH_DESCRIPTORS_PORT="$STATE_PORT" \
  WORKBENCH_DESCRIPTORS_DATABASE=annotator WORKBENCH_DESCRIPTORS_USER=descriptor_reader WORKBENCH_DESCRIPTORS_SSLMODE=disable

# The secret store the viewer signs its media links in, waited for: the viewer reads its settings at start. They and the
# token it logs in with are in a directory of this stack's own: another stack's store refuses this one's token.
STORE_OUT="$DEV_SECRETS/secret-store-$EDGE_PORT"
mkdir -p "$STORE_OUT" && rm -f "$STORE_OUT/env"
run store uv run --no-sync python -m scripts.local_secret_store --port "$STORE_PORT" --out "$STORE_OUT"
for _ in $(seq 1 300); do
  [ -s "$STORE_OUT/env" ] && break
  sleep 0.1
done
if [ ! -s "$STORE_OUT/env" ]; then
  echo "the secret store did not start within 30 s; stopping" >&2
  trap - INT TERM
  stop
  exit 1
fi

# The viewer alone logs in to the store: its settings are its process's, no other service's. It asks derive for a
# document's waveform, and derive reads the cell back through the viewer's signed media door, holding nothing else.
run viewer sh -c '. "$1" && shift && exec "$@"' viewer "$STORE_OUT/env" \
  env VIEWER_DERIVE_URL="http://$LOOPBACK:$DERIVE_PORT" \
  uv run --no-sync uvicorn viewer.main:app --host "$LOOPBACK" --port "$VIEWER_PORT" --no-access-log
run derive env DERIVE_MEDIA_URL="http://$LOOPBACK:$VIEWER_PORT/api/signed-media" MALLOC_ARENA_MAX=2 OPENBLAS_NUM_THREADS=1 \
  uv run --no-sync uvicorn derive.main:app --host "$LOOPBACK" --port "$DERIVE_PORT" --no-access-log
run search uv run --no-sync uvicorn search.main:app --host "$LOOPBACK" --port "$SEARCH_PORT" --no-access-log
run annotator uv run --no-sync uvicorn annotator.main:app --host "$LOOPBACK" --port "$ANNOTATOR_PORT" --no-access-log
MODEL_STAND_IN_HOST="$LOOPBACK" MODEL_STAND_IN_PORT="$MODEL_PORT" run model uv run --no-sync python -m annotator.model_endpoint.stand_in
run edge env -C "$ROOT/frontend/app" PORT="$EDGE_PORT" HOST="$LOOPBACK" WORKBENCH_APP_CONFIG_FILE="$APP_CONFIG" \
  VIEWER_API="http://$LOOPBACK:$VIEWER_PORT" SEARCH_API="http://$LOOPBACK:$SEARCH_PORT" ANNOTATOR_API="http://$LOOPBACK:$ANNOTATOR_PORT" \
  bun edge.ts

# Ready when each service answers its own liveness probe and the edge serves this stack's own /config.json, which
# another program on the edge's port would not.
ready() {
  for port in "$VIEWER_PORT" "$SEARCH_PORT" "$ANNOTATOR_PORT" "$DERIVE_PORT"; do
    curl -fsS -o /dev/null "http://$LOOPBACK:$port/livez" 2>/dev/null || return 1
  done
  [ "$(curl -fsS "http://$LOOPBACK:$EDGE_PORT/config.json" 2>/dev/null)" = "$(cat "$APP_CONFIG")" ]
}
stopped_while_starting() {
  for pid in "${!NAMES[@]}"; do
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "the ${NAMES[$pid]} stopped while starting; stopping the rest" >&2
      return 0
    fi
  done
  return 1
}
up=false
for _ in $(seq 1 120); do
  if ready; then up=true && break; fi
  if stopped_while_starting; then break; fi
  sleep 0.5
done
if [ "$up" != true ]; then
  [ "$(jobs -rp | wc -l)" -lt "${#NAMES[@]}" ] || echo "the local stack did not become ready within 60 s; stopping it" >&2
  trap - INT TERM
  stop
  exit 1
fi

# Loopback only, checked rather than assumed: a listener this stack opened on any other address is refused.
if command -v ss >/dev/null; then
  for port in "$EDGE_PORT" "$((EDGE_PORT + 1000))" "$VIEWER_PORT" "$SEARCH_PORT" "$ANNOTATOR_PORT" "$STATE_PORT" "$MODEL_PORT"; do
    wide=$(ss -ltnH "sport = :$port" | awk '{print $4}' | grep -v "^$LOOPBACK:" || true)
    if [ -n "$wide" ]; then
      echo "port $port listens beyond the loopback ($wide); stopping the local stack" >&2
      trap - INT TERM
      stop
      exit 1
    fi
  done
fi

echo
echo "  the workbench is up: http://$LOOPBACK:$EDGE_PORT/datasets"
echo

# Any child that stops ends the stack: the rest are stopped, and the script names which one and fails.
set +e
wait -n -p stopped
status=$?
trap - INT TERM
echo "the ${NAMES[${stopped:-0}]:-stack} stopped (exit $status); stopping the rest" >&2
stop
exit 1
