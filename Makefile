.PHONY: help install sync local local-stop test lint forbidden-names fmt typecheck check frontend-check frontend-fmt sjobod-contract sjobod-contract-refresh app-dev app-e2e dagger-e2e perf-readings scale-readings people-readings live-readings publish-readings label-readings sql-readings image claude-bootstrap openfga openbao rustfs postgres fga-test fga-model model-protocol chart-check \
	deploy-dev undeploy-dev dev-clean-tree dev-images dev-postgres dev-openfga dev-model-stand-in dev-release dev-readback dev-live-suite \
	dev-undeploy-release dev-undeploy-model-stand-in dev-undeploy-openfga dev-undeploy-postgres dev-undeploy-namespace

# Every image and gate also runs through Dagger (`dagger call <fn>`), so CI and a laptop run the same thing: at the version
# dagger.json names, which scripts/dagger.sh fetches and checks.
DAGGER ?= bash $(CURDIR)/scripts/dagger.sh
# A host's own settings, in files git does not track: first the host's, read by every checkout and worktree of this
# repository alike, then this checkout's, which may override it. A host that shares one Dagger engine between
# repositories names it in the host's file, `export DAGGER_ENGINE := container+docker://<engine>`, so every target's
# Dagger call reaches that engine: a call with no engine named starts the CLI's own, which removes every engine named
# `dagger-engine-*`. A setting kept in one checkout's `local.mk` alone is missed by a worktree made later.
HOST_SETTINGS ?= $(or $(XDG_CONFIG_HOME),$(HOME)/.config)/workbench/local.mk
-include $(HOST_SETTINGS)
-include local.mk
PYTEST_WORKERS ?= 8

# The command-line tools (uv, bun, helm, kubectl, prek) at the versions mise.toml names, first on every recipe's PATH: a
# missing one is installed here, against mise.lock, since a tool mise lacks would else be whichever the host has. Running a
# checkout's make is trusting it, so a new worktree needs no `mise trust`. Without mise a target runs on the host's own
# tools and says so; a CI container has its own by its image.
ifneq ($(shell command -v mise),)
export MISE_TRUSTED_CONFIG_PATHS := $(CURDIR)
TOOLS := $(shell mise -C $(CURDIR) install --quiet >&2 && mise -C $(CURDIR) bin-paths | paste -sd: -)
ifeq ($(TOOLS),)
$(error mise could not provide the tools mise.toml names, as it says above)
endif
export PATH := $(TOOLS):$(PATH)
else ifeq ($(CI),)
$(warning mise is not installed, so this runs on the tools of this machine, whatever their versions: https://mise.jdx.dev/installing-mise.html)
endif

help:
	@echo "Targets: install local local-stop test lint fmt typecheck check chart-check frontend-check app-dev app-e2e SPEC= GREP= dagger-e2e fga-test fga-model openfga openbao postgres image NAME=<stem> claude-bootstrap"
	@echo "Dev cluster (docs/DEPLOY.md): deploy-dev undeploy-dev, or one step at a time: dev-images dev-postgres dev-openfga dev-model-stand-in dev-release dev-readback; the live lakehouse suite: dev-live-suite"

# The pinned OpenFGA server the offline suite asserts authorization against (tests/openfga.py), exported from the image
# `.dagger/main.go` pins, so a developer box and `dagger call test` evaluate the model with one server. `dagger core` runs
# from outside the repository so it does not load this repository's module first.
OPENFGA_BIN := $(CURDIR)/.localbin/openfga
OPENFGA_IMAGE = $(shell sed -n 's/^[[:space:]]*OpenfgaImage[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p' .dagger/main.go)
FGA_CLI_IMAGE = $(shell sed -n 's/^[[:space:]]*FgaCliImage[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p' .dagger/main.go)
AUTH_MODEL = packages/workbench/src/workbench/governed/auth
$(OPENFGA_BIN): .dagger/main.go
	@mkdir -p $(dir $@)
	cd /tmp && $(DAGGER) core container from --address=$(OPENFGA_IMAGE) file --path=/openfga export --path=$@
	@chmod +x $@ && touch $@
openfga: $(OPENFGA_BIN)

# The pinned OpenBao the offline suite (tests/openbao.py) and the local stack sign media links and issue database logins
# with, a `bao server -dev` on the loopback: the binary of the image `.dagger/main.go` pins, the one the platform's
# development stand-in runs.
OPENBAO_BIN := $(CURDIR)/.localbin/bao
OPENBAO_IMAGE = $(shell sed -n 's/^[[:space:]]*OpenbaoImage[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p' .dagger/main.go)
$(OPENBAO_BIN): .dagger/main.go
	@mkdir -p $(dir $@)
	cd /tmp && $(DAGGER) core container from --address=$(OPENBAO_IMAGE) file --path=/usr/bin/bao export --path=$@
	@chmod +x $@ && touch $@
openbao: $(OPENBAO_BIN)

# The pinned RustFS the offline suite (tests/rustfs.py) exports to, exported from the image `.dagger/main.go` pins.
RUSTFS_BIN := $(CURDIR)/.localbin/rustfs
RUSTFS_IMAGE = $(shell sed -n 's/^[[:space:]]*RustfsImage[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p' .dagger/main.go)
$(RUSTFS_BIN): .dagger/main.go
	@mkdir -p $(dir $@)
	cd /tmp && $(DAGGER) core container from --address=$(RUSTFS_IMAGE) file --path=/usr/bin/rustfs export --path=$@
	@chmod +x $@ && touch $@
rustfs: $(RUSTFS_BIN)

# The pinned PostgreSQL server the offline suite (tests/postgres.py) and the local stack run the annotator's state on,
# exported from the image `.dagger/main.go` pins as a relocatable tree (`scripts/postgres-server.sh`), so a developer
# box and `dagger call test` run one server.
POSTGRES_DIR := $(CURDIR)/.localbin/postgres
POSTGRES_IMAGE = $(shell sed -n 's/^[[:space:]]*PostgresImage[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p' .dagger/main.go)
$(POSTGRES_DIR)/bin/postgres: .dagger/main.go scripts/postgres-server.sh
	rm -rf $(POSTGRES_DIR)
	cd /tmp && $(DAGGER) core container from --address=$(POSTGRES_IMAGE) \
		with-file --path=/postgres-server.sh --source=$(CURDIR)/scripts/postgres-server.sh \
		with-exec --args=sh,/postgres-server.sh directory --path=/out export --path=$(POSTGRES_DIR)
	@touch $@
postgres: $(POSTGRES_DIR)/bin/postgres

# The authorization model's own tests, and model.json checked to be model.fga's compiled form.
fga-test:
	$(DAGGER) call fga-test

# The chart's alert rules under the pinned promtool: valid, and each firing and quiet (tests/alerts/rules_test.yml).
alert-rules-check:
	$(DAGGER) call alert-rules

# Regenerate model.json from model.fga with the pinned CLI, after editing the model.
fga-model:
	cd /tmp && $(DAGGER) core container from --address=$(FGA_CLI_IMAGE) with-directory --path=/auth --source=$(CURDIR)/$(AUTH_MODEL) \
		with-exec --args=/fga,model,transform,--file,/auth/model.fga stdout 2>/dev/null | python3 -m json.tool --sort-keys --indent 2 > $(CURDIR)/.localbin/model.json
	mv $(CURDIR)/.localbin/model.json $(CURDIR)/$(AUTH_MODEL)/model.json

install: sync claude-bootstrap
	prek install --hook-type pre-commit --hook-type commit-msg

sync:
	uv sync --all-packages
	bun --cwd=frontend install

# The workbench on this machine, with real data: install, build the app, seed the demo sources (a directory catalog
# standing in for a lakehouse, a lance-namespace directory catalog and a bare table, `scripts/local-sources.json`), and run the services and the app behind its Gateway stand-in on one origin, on the loopback
# (`scripts/local-stack.sh`, which prints the URL to open, by default http://127.0.0.1:8700/datasets). LOCAL_CATALOG
# names the root they live under; EDGE_PORT and the *_PORT variables move the ports, and a port already in use is refused.
# The ports are checked first, before anything is installed or built: a build replaces the files a running stack serves.
LOCAL_CATALOG ?= $(or $(TMPDIR),/tmp)/workbench-catalog
local:
	bash scripts/local-stack.sh check
	$(MAKE) sync postgres openbao
	bun --cwd=frontend/app run build
	SEED=1 LOCAL_CATALOG=$(LOCAL_CATALOG) bash scripts/local-stack.sh

# Stop the local stack `make local` started on EDGE_PORT (8700), and wait until its ports are free.
local-stop:
	bash scripts/local-stack.sh stop

test: $(OPENFGA_BIN) $(OPENBAO_BIN) $(RUSTFS_BIN) $(POSTGRES_DIR)/bin/postgres
	uv run pytest -m "not e2e" -n $(PYTEST_WORKERS) --dist loadgroup

lint: forbidden-names sjobod-contract
	uv run ruff check .
	uv run ruff format --check .
	uv run lint-imports
	bun --cwd=frontend run lint

# No file names the organisation or the institution this repository must not name, outside the allow-list
# (scripts/forbidden_names.py, scripts/forbidden-names.allow).
forbidden-names:
	uv run python scripts/forbidden_names.py

# The vendored contract (docs/sjobod) against the lakehouse as deployed, or Sjöbod's main with no cluster to ask
# (scripts/sjobod_contract.py): a door the workbench uses that changed fails here the day it deploys, or, with no cluster,
# the day it merges (read from a URL) or the day the named checkout fetches it. Sjöbod's repository is the host's to name,
# in its HOST_SETTINGS file (`export SJOBOD_CONTRACT_SOURCE := <a sjobod checkout's path, or a git URL>`); unset, this fails
# saying so.
sjobod-contract:
	uv run python scripts/sjobod_contract.py

# Vendor the lakehouse's current contract into docs/sjobod (record its commit in docs/sjobod/PROVENANCE.md), then run the
# live suite against the lakehouse it was read from, so a refresh is proven against the real thing before it lands.
sjobod-contract-refresh:
	uv run python scripts/sjobod_contract.py --refresh
	$(MAKE) dev-live-suite

fmt:
	uv run ruff format .
	uv run ruff check --fix .
	bun --cwd=frontend run fmt

typecheck:
	uv run ty check
	bun --cwd=frontend run check

check: lint typecheck fga-test
	bun --cwd=frontend run fmt:check
	bun --cwd=frontend run knip

frontend-check:
	bun --cwd=frontend run check
	bun --cwd=frontend run lint
	bun --cwd=frontend run fmt:check
	bun --cwd=frontend run test
	bun --cwd=frontend run knip

# The app (frontend/app) under `vite dev` on :5173: /config.json from WORKBENCH_APP_CONFIG_FILE (else
# frontend/app/dev/config.json), /api proxied to the Gateway at WORKBENCH_EDGE_URL (default :8700, the local stack's edge).
app-dev:
	bun --cwd=frontend/app run dev

# The app's Playwright suite on the BUILT app, behind edge.ts with its mock issuer and services. SPEC names spec files
# (paths or file names, matched as Playwright matches its arguments) and GREP a title regex (`-g`); with neither the
# whole suite runs. Both are taken from the command line only (`make app-e2e SPEC=… GREP=…`): assigned here, a SPEC or
# GREP exported in the shell cannot narrow a gate run unseen. The recipe hands them to the shell unexpanded by make
# (`$(value …)`, exported), so a title's apostrophe or a regex's `$` reaches Playwright as typed. Each run waits for the
# host's one Playwright lock: one run at a time on a host, whatever checkout or worktree starts it. E2E_PORT_BASE (4310)
# moves the window of 16 ports the suite listens on (`frontend/app/e2e/ports.ts`), so a run never meets a foreign
# server on them. dagger-e2e runs the same in Dagger, the gate's container, under the same lock; `dagger call
# app-end-to-end` itself takes no lock (CI has no host to share).
E2E_LOCK ?= /tmp/workbench-playwright.lock
SPEC :=
GREP :=
app-e2e dagger-e2e: export E2E_SPEC = $(value SPEC)
app-e2e dagger-e2e: export E2E_GREP = $(value GREP)
app-e2e:
	flock $(E2E_LOCK) bun --cwd=frontend/app run test:e2e $$E2E_SPEC $${E2E_GREP:+-g "$$E2E_GREP"}

dagger-e2e:
	flock $(E2E_LOCK) $(DAGGER) call app-end-to-end $${E2E_SPEC:+--spec="$$E2E_SPEC"} $${E2E_GREP:+--grep="$$E2E_GREP"}

# The canvases' performance readings (docs/PERFORMANCE.md): the gestures of `frontend/app/perf/gestures.ts` on the
# stress items (`scripts/readings/stress_items.py`) of a stack that is already running, one JSON per case under
# `perf-readings/<commit>/`. A recording on this machine's GPU, never a gate. PERF_BASE names the stack's edge (the
# local stack's by default), PERF_HEADED=1 runs it in a window, PERF_TRACE=1 keeps a DevTools trace of each opening.
# Then the readings of a video on the app's own decoder (`frontend/app/perf/films.ts`), on the browser suite's mock
# services and films; PERF_FILMS names a folder of films kept out of git (`scripts/test_films.py --sized`, `--long`),
# PERF_FILM a film of the owner's corpus.
perf-readings:
	bun --cwd=frontend/app run perf:readings
	bun --cwd=frontend/app run perf:films

# The data path at scale (docs/PERFORMANCE.md § The data path at scale): writes the synthetic datasets the store lacks
# (`scripts/readings/seed_scale_corpus.py`: 1M rows, 1M in 500 fragments, 10M), then for each starts the local stack on ports of
# its own (8800 to 8807 and 9800, `scripts/readings/scale_stack.py`) reading them, takes the server readings (cold, then warm),
# the memory and the browser readings and stops it (`scripts/readings/scale_readings.py`), one JSON per case under SCALE_OUT
# (`perf-readings/<commit>/scale/`), each run under SCALE_OUT/run-<n> when SCALE_RUNS is more than 1. A recording on this
# machine, never a gate. SCALE_STORE=s3 (or disk,s3) writes and reads them in the pinned RustFS (`make rustfs`, on 8808)
# behind a proxy on 8809 that delays each request by each of SCALE_LATENCY_MS in turn and counts what the store answered
# (`scripts/readings/scale_store.py`); the stack reads that bucket anonymously. SCALE_DATASETS and SCALE_PHASES narrow it; the
# catalog, the store's volume under it and the stack's database under it stay outside git (about 2.6 GB at full size for
# each store). The port check runs first, on the standard library alone, before anything is installed or built.
SCALE_CATALOG ?= $(or $(TMPDIR),/tmp)/workbench-scale-catalog
SCALE_DATASETS ?= m1,m1f,m10
SCALE_PHASES ?= server,memory,browser
SCALE_STORE ?= disk
SCALE_LATENCY_MS ?= 0,20
SCALE_RUNS ?= 1
SCALE_OUT ?=
scale-readings:
	uv run --isolated --no-project python -m scripts.readings.scale_stack --catalog $(SCALE_CATALOG) --store $(SCALE_STORE)
	$(MAKE) sync postgres openbao $(if $(findstring s3,$(SCALE_STORE)),rustfs)
	bun --cwd=frontend/app run build
	uv run --no-sync python -m scripts.readings.scale_readings --catalog $(SCALE_CATALOG) --datasets $(SCALE_DATASETS) --phases $(SCALE_PHASES) \
		--store $(SCALE_STORE) $(if $(findstring s3,$(SCALE_STORE)),--latency-ms $(SCALE_LATENCY_MS)) --runs $(SCALE_RUNS) \
		$(if $(SCALE_OUT),--out $(abspath $(SCALE_OUT)))

# Many people at once (docs/PERFORMANCE.md § Many people at once): 1, 10, 50 and 100 people, each signed in as themselves,
# reading and then labeling the 1M-row dataset on two copies of each service, each in a control group with its pod's limits
# (`systemd-run --user`), over a stand-in lakehouse that waits before each call and counts it (`scripts/readings/people_readings.py`),
# one JSON per case under PEOPLE_OUT (`perf-readings/<commit>/people/`). It listens on 8808 to 8819. PEOPLE and
# PEOPLE_VISITS narrow it; PEOPLE_CODE takes the reading of another checkout's services, installed there, so a change is
# read before and after by one command. A recording on this machine, never a gate.
PEOPLE_CATALOG ?= $(or $(TMPDIR),/tmp)/workbench-people-catalog
PEOPLE ?= 1,10,50,100
PEOPLE_VISITS ?= read,label
PEOPLE_CODE ?=
PEOPLE_OUT ?=
people-readings: sync rustfs postgres openfga
	uv run --no-sync python -m scripts.readings.people_readings --catalog $(PEOPLE_CATALOG) --people $(PEOPLE) --visits $(PEOPLE_VISITS) \
		$(if $(PEOPLE_CODE),--code $(abspath $(PEOPLE_CODE))) $(if $(PEOPLE_OUT),--out $(abspath $(PEOPLE_OUT)))

# Live updates with many people (docs/PERFORMANCE.md § Live updates with many people, #174): the same labeling visit by 100
# people in one project, with its live updates off and on, in a small project and in one of 100,000 items more
# (`scripts/readings/people_readings.py`), one JSON per case under LIVE_OUT (`perf-readings/<commit>/live/`), each about a
# minute. It listens where `people-readings` does. A recording on this machine, never a gate.
LIVE_PEOPLE ?= 100
LIVE_ITEMS ?= 0,100000
LIVE ?= off,on
LIVE_PAGES ?= 0
LIVE_CODE ?=
LIVE_OUT ?= perf-readings/$(shell git rev-parse --short=8 HEAD)/live
live-readings: sync rustfs postgres openfga
	uv run --no-sync python -m scripts.readings.people_readings --catalog $(PEOPLE_CATALOG) --visits label --people $(LIVE_PEOPLE) \
		--live $(LIVE) --items $(LIVE_ITEMS) --pages $(LIVE_PAGES) $(if $(LIVE_CODE),--code $(abspath $(LIVE_CODE))) --out $(abspath $(LIVE_OUT))

# A publish and an export of any size (docs/PERFORMANCE.md § A publish and an export of any size, #91): projects of 50,000 and
# 1,000,000 labels, each published, exported, and both at once, by one copy of the annotator in a control group with its
# pod's limits (`systemd-run --user`), over the suite's stand-in lakehouse and the pinned RustFS, while a person saves in
# another project (`scripts/readings/publish_readings.py`), one JSON per case under PUBLISH_OUT
# (`perf-readings/<commit>/publish/`). It listens on 8820. PUBLISH_LABELS, PUBLISH_EACH (labels an item) and PUBLISH_RUNS
# narrow it; PUBLISH_CODE takes the reading of another checkout's annotator, installed there, so a change is read before
# and after by one command. A recording on this machine, never a gate.
PUBLISH_LABELS ?= 50000,1000000
PUBLISH_EACH ?= 20
PUBLISH_RUNS ?= publish,export,both
PUBLISH_CODE ?=
PUBLISH_OUT ?=
publish-readings: sync rustfs postgres openfga
	uv run --no-sync python -m scripts.readings.publish_readings --labels $(PUBLISH_LABELS) --each $(PUBLISH_EACH) --runs $(PUBLISH_RUNS) \
		$(if $(PUBLISH_CODE),--code $(abspath $(PUBLISH_CODE))) $(if $(PUBLISH_OUT),--out $(abspath $(PUBLISH_OUT)))

# What an item's published labels cost (docs/PERFORMANCE.md § An item's published labels, #163): a publish of 1,000,000
# labels, written once under LABEL_CATALOG, read through the viewer's doors on the disk and in the pinned RustFS behind a
# proxy that waits before each request, as a publish leaves it and with an index on the items' keys
# (`scripts/readings/label_readings.py`), one JSON per case under LABEL_OUT (`perf-readings/<commit>/labels/`). About a minute. A
# recording on this machine, never a gate.
LABEL_CATALOG ?= $(or $(TMPDIR),/tmp)/workbench-label-catalog
LABEL_STORES ?= disk,s3
LABEL_OUT ?=
label-readings: sync rustfs
	uv run --no-sync python -m scripts.readings.label_readings --catalog $(LABEL_CATALOG) --stores $(LABEL_STORES) \
		$(if $(LABEL_OUT),--out $(abspath $(LABEL_OUT)))

# What read-only SQL over a dataset's tables costs (docs/PERFORMANCE.md § Read-only SQL over a dataset's tables, #151):
# on the scale datasets (written first where SCALE_CATALOG lacks them), each query of a fixed set on Lance's own SQL
# (`LanceDataset.sql`) and lance-csr's `SqlEngine`, each case in a process of its own under a 16 GiB address-space limit,
# then the same heavy queries stopped every way a door could stop them, and the statements that write or read outside
# the dataset (`scripts/readings/sql_readings.py`, `scripts/readings/sql_case.py`), one JSON per case under SQL_OUT
# (`perf-readings/<commit>/sql/`). Starts no stack and listens on no port. SQL_DATASETS, SQL_PHASES (queries, stops,
# writes, ffi) and SQL_ENGINES narrow it. A recording on this machine, never a gate.
SQL_DATASETS ?= m1,m1f,m10
SQL_PHASES ?= queries,stops,writes,ffi
SQL_ENGINES ?= lance,csr-lance,csr
SQL_OUT ?=
sql-readings:
	uv run --group sql-readings python -m scripts.readings.sql_readings --catalog $(SCALE_CATALOG) --datasets $(SQL_DATASETS) --phases $(SQL_PHASES) \
		--engines $(SQL_ENGINES) $(if $(SQL_OUT),--out $(abspath $(SQL_OUT)))

# make image NAME=media    → .docker/media.dockerfile, built by Dagger (never docker); NAME=frontend is the app
image:
	$(DAGGER) call image --name=$(NAME)

# The chart renders and lints in each shape a deployment takes: the development estate's overlay (with its demo volume,
# the Job that fills it and the source reading it at a path on its claim, `demo`, and the Job loading the same datasets
# into its lakehouse, `demo.lakehouse`), a platform's (an https
# IdP that binds tokens, a Sjöbod lakehouse by reference), a release with no lakehouse at all (a directory catalog on a
# claim and a bare table on a store), and one with sign-in off reading one table on a claim. A platform's derive reads
# the cluster's public issuer (`CHART_ISSUER`).
CHART_APIS = --api-versions generators.external-secrets.io/v1alpha1/Password
CHART_STATE = --set state.host=pg.example --set secretStore.address=https://bao.example --set state.ca.name=pg-ca \
	--set state.proofRecorders.annotator=proofs_annotator --set state.proofRecorders.viewer=proofs_viewer --set state.proofRecorders.search=proofs_search \
	$(CHART_MODELS)
# Search's model servers, which the chart requires, for the renders of a platform's values: addresses that resolve
# nowhere (RFC 2606 `.invalid`).
CHART_MODELS = --set media.models.embedUrl=http://embed.invalid:8001 --set media.models.rerankUrl=http://rerank.invalid:8002
CHART_ISSUER = --set derive.callerIssuer.issuer=https://oidc.cluster.example --set 'derive.callerIssuer.peers[0].ipBlock.cidr=203.0.113.0/24'
CHART_PLATFORM = --set auth.oidc.issuer=https://id.example --set auth.oidc.idpId=corp --set auth.oidc.publicOrigin=https://wb.example \
	--set auth.oidc.client.id=workbench-exchange --set auth.oidc.client.secret.name=wb-client --set auth.lakehouse.audience=lakehouse --set 'sources[0].name=lake' --set 'sources[0].kind=sjobod' --set 'sources[0].uri=https://lakehouse.example' \
	--set auth.fga.apiUrl=https://fga.example --set 'route.parentRefs[0].name=gw' $(CHART_ISSUER)
CHART_NO_LAKEHOUSE = --set auth.oidc.issuer=https://id.example --set auth.oidc.idpId=corp --set auth.oidc.publicOrigin=https://wb.example \
	--set 'sources[0].name=archive' --set 'sources[0].kind=namespace' --set 'sources[0].impl=dir' --set 'sources[0].claim=archive' --set 'sources[0].annotatable=true' \
	--set 'sources[0].readers.orgs[0]=acme' --set 'sources[0].readers.people[0]=corp~ada' \
	--set 'sources[1].name=scans' --set 'sources[1].kind=tables' --set 'sources[1].uri=s3://bucket/scans.lance' \
	--set 'sources[1].storage.region=eu-north-1' --set 'sources[1].storage.aws_role_arn=arn:aws:iam::1:role/scans' \
	--set 'sources[1].storage.aws_web_identity_token_file=/var/run/secrets/workbench/store/token' --set storeIdentity.audience=sts.amazonaws.com \
	--set auth.fga.apiUrl=https://fga.example \
	--set 'route.parentRefs[0].name=gw' $(CHART_ISSUER)
# The model protocol's OpenAPI document, written from the stand-in endpoint that speaks it (docs/model-protocol.md).
model-protocol:
	uv run python -m annotator.model_endpoint.stand_in --openapi > docs/model-protocol-openapi.json

chart-check:
	uv run python -m workbench.source_keys | diff - chart/files/source-keys.json
	helm lint chart -f deploy/values-dev.yaml
	helm template workbench chart -n workbench $(CHART_APIS) -f deploy/values-dev.yaml >/dev/null
	helm template workbench chart -n workbench $(CHART_APIS) $(CHART_STATE) $(CHART_PLATFORM) >/dev/null
	helm template workbench chart -n workbench $(CHART_APIS) $(CHART_STATE) $(CHART_NO_LAKEHOUSE) >/dev/null
	helm template workbench chart -n workbench $(CHART_APIS) $(CHART_STATE) --set auth.enabled=false --set route.enabled=false \
		--set 'sources[0].name=scans' --set 'sources[0].kind=tables' --set 'sources[0].claim=scans' --set 'sources[0].path=scans.lance' \
		>/dev/null
	@# A Job's pod template cannot change in place: a change to any field of the demo seed's must name a new Job.
	@seed() { helm template workbench chart -n workbench $(CHART_APIS) -f deploy/values-dev.yaml --set demo.image.pullPolicy=$$1 \
		| grep -o 'workbench-demo-seed-[0-9a-f]\{10\}' | sort -u; }; \
		test "$$(seed IfNotPresent)" != "$$(seed Always)" || { echo "the demo seed Job keeps its name when its pod template changes" >&2; exit 1; }
	@# The same for the demo loader's Job.
	@load() { helm template workbench chart -n workbench $(CHART_APIS) -f deploy/values-dev.yaml --set demo.image.pullPolicy=$$1 \
		| grep -o 'workbench-demo-load-[0-9a-f]\{10\}' | sort -u; }; \
		test -n "$$(load IfNotPresent)" && test "$$(load IfNotPresent)" != "$$(load Always)" || { echo "the demo loader Job keeps its name when its pod template changes" >&2; exit 1; }
	bash scripts/chart-refusals.sh
	helm lint deploy/fixtures/postgres/chart
	helm template workbench-postgres deploy/fixtures/postgres/chart -n workbench $(CHART_APIS) >/dev/null
	helm lint deploy/fixtures/openfga/chart --set mirror.image.tag=dev
	helm lint deploy/fixtures/model-stand-in/chart --set image.tag=dev
	helm template workbench-model-stand-in deploy/fixtures/model-stand-in/chart -n workbench --set image.tag=dev >/dev/null
	helm template workbench-openfga deploy/fixtures/openfga/chart -n workbench --set mirror.image.tag=dev >/dev/null
	@! helm template workbench-openfga deploy/fixtures/openfga/chart -n workbench --set mirror.image.tag=dev --set secretStore.address= >/dev/null 2>&1 \
		|| { echo "the OpenFGA fixture renders with no secret store to rotate its database password" >&2; exit 1; }
	@! helm template workbench-openfga deploy/fixtures/openfga/chart -n workbench --set mirror.image.tag=dev --set replicas=2 >/dev/null 2>&1 \
		|| { echo "the OpenFGA fixture renders two replicas, each migrating the schema with no lock" >&2; exit 1; }
	@! helm template workbench-openfga deploy/fixtures/openfga/chart -n workbench --set mirror.image.tag=dev --set mirror.port=9090 >/dev/null 2>&1 \
		|| { echo "the OpenFGA fixture renders reading its keys from a mirror it does not run" >&2; exit 1; }
	bash scripts/fixture-policies.sh
	uv run python scripts/mounted_credentials.py --render "development=$(CHART_APIS) -f deploy/values-dev.yaml" \
		--render "platform=$(CHART_APIS) $(CHART_STATE) $(CHART_PLATFORM)"

# ── The development cluster (docs/DEPLOY.md) ──────────────────────────────────────────────────────────────────────────
# One entry point, `make deploy-dev`, and each step its own target, each safe to run again. Values come from git alone
# (`deploy/values-dev.yaml` and the commit's image tags, with --reset-values): nothing is read back from a release.
# Its Dagger calls reach the engine the host names, as every target's do (`HOST_SETTINGS` above).
DEV_NAMESPACE ?= workbench
DEV_RELEASE ?= workbench
DEV_POSTGRES_RELEASE ?= workbench-postgres
DEV_OPENFGA_RELEASE ?= workbench-openfga
DEV_MODEL_STAND_IN_RELEASE ?= workbench-model-stand-in
DEV_REGISTRY_PUSH ?= 172.17.0.1:5000
DEV_TAG = $(shell git rev-parse --short=12 HEAD)
DEV_GATEWAY_HOST ?= workbench.localhost
DEV_HELM = helm --namespace $(DEV_NAMESPACE)

# What the workbench asks of the lakehouse's platform fixtures is not installed from here: its sign-in clients at the
# development Dex (`deploy/dex-client.yaml`) and its store's bucket and policy (`deploy/lakehouse-client.yaml`) are values
# the lakehouse's install is handed (docs/DEPLOY.md). Its project, warehouses and grants in the catalog are the
# lakehouse's resources (`deploy/lakehouse-tenant.yaml`), which the estate's administrator applies with Sjöbod's
# `make k3s-tenants`: no target here declares anything in the lakehouse or calls the catalog (`dev-live-suite` does,
# making and removing a scratch tenant of its own).
deploy-dev: dev-clean-tree dev-images dev-postgres dev-openfga dev-model-stand-in dev-release dev-readback

# Images are named by the commit they are built from, so the tree must be that commit.
dev-clean-tree:
	@test -z "$$(git status --porcelain)" || { echo "the working tree is not clean: images are tagged by the commit ($(DEV_TAG)); commit or stash first" >&2; exit 1; }

# media (the viewer and search), derive (the viewer's media parser), demo (the demo's seeder and loader), the annotator and
# the app, published to the development registry the cluster pulls from
# as localhost:5000 (the bridge address here, since the engine is itself a container).
dev-images: dev-clean-tree
	$(DAGGER) call image --name=media publish --address=$(DEV_REGISTRY_PUSH)/workbench-media:$(DEV_TAG)
	$(DAGGER) call image --name=derive publish --address=$(DEV_REGISTRY_PUSH)/workbench-derive:$(DEV_TAG)
	$(DAGGER) call image --name=demo publish --address=$(DEV_REGISTRY_PUSH)/workbench-demo:$(DEV_TAG)
	$(DAGGER) call image --name=annotator publish --address=$(DEV_REGISTRY_PUSH)/workbench-annotator:$(DEV_TAG)
	$(DAGGER) call image --name=frontend publish --address=$(DEV_REGISTRY_PUSH)/workbench-app:$(DEV_TAG)

# The development PostgreSQL (deploy/fixtures/postgres), standing in for a platform's: the annotator's state and the
# development OpenFGA's tuples are databases on it, so it comes before both.
dev-postgres:
	$(DEV_HELM) upgrade --install $(DEV_POSTGRES_RELEASE) deploy/fixtures/postgres/chart --create-namespace --reset-values \
		--description "workbench fixture: not for production" --wait --timeout 10m

# The workbench's own OpenFGA (deploy/fixtures/openfga), before the release: its model writer runs against it. Its issuer
# mirror runs from the media image at this commit (`dev-images` first).
dev-openfga:
	$(DEV_HELM) upgrade --install $(DEV_OPENFGA_RELEASE) deploy/fixtures/openfga/chart --create-namespace --reset-values \
		--set-string mirror.image.tag=$(DEV_TAG) --description "workbench fixture: not for production" --wait --timeout 10m

# The stand-in model endpoint (deploy/fixtures/model-stand-in), from the annotator's image at this commit: what the
# release's `models.endpoint.url` names in development.
dev-model-stand-in:
	$(DEV_HELM) upgrade --install $(DEV_MODEL_STAND_IN_RELEASE) deploy/fixtures/model-stand-in/chart --create-namespace --reset-values \
		--set-string image.tag=$(DEV_TAG) --description "workbench fixture: not for production" --wait --timeout 5m

dev-release:
	$(DEV_HELM) upgrade --install $(DEV_RELEASE) chart --create-namespace --reset-values -f deploy/values-dev.yaml \
		--set-string image.tag=$(DEV_TAG) --set-string media.image.tag=$(DEV_TAG) --set-string app.image.tag=$(DEV_TAG) \
		--set-string derive.image.tag=$(DEV_TAG) --set-string demo.image.tag=$(DEV_TAG) \
		--wait --wait-for-jobs --timeout 15m

# Every workload Ready, and the route answering the app's own /config.json through the Gateway under the workbench's host.
dev-readback:
	kubectl --namespace $(DEV_NAMESPACE) wait --for=condition=Available deployment --all --timeout=300s
	kubectl --namespace $(DEV_NAMESPACE) rollout status statefulset/$(DEV_POSTGRES_RELEASE) --timeout=300s
	@gateway="$$(kubectl --namespace kube-system get gateway traefik-gateway -o jsonpath='{.status.addresses[0].value}')"; \
		curl -fsS -H 'Host: $(DEV_GATEWAY_HOST)' "http://$$gateway/config.json" >/dev/null \
		&& echo "the workbench answers at http://$(DEV_GATEWAY_HOST):8080 (through the port-forward to the Gateway)"

# The annotator's live lakehouse suite (services/annotator/tests/live) against the release and the lakehouse beside it,
# each address and credential derived from `deploy/values-dev.yaml`, `deploy/dex-client.yaml` and the cluster
# (`scripts/dev_live_suite.py`); it makes and removes its own scratch tenant through the catalog's doors and writes
# nothing else. Needs the live suite's client at the lakehouse's Dex (docs/DEPLOY.md). LIVE_SUITE_ARGS reach pytest.
LIVE_SUITE_ARGS ?=
dev-live-suite:
	uv run python scripts/dev_live_suite.py $(LIVE_SUITE_ARGS)

undeploy-dev: dev-undeploy-release dev-undeploy-model-stand-in dev-undeploy-openfga dev-undeploy-postgres dev-undeploy-namespace
	@echo "left: the images workbench-media, workbench-derive, workbench-demo, workbench-annotator and workbench-app in the development registry, and what the lakehouse's install carries for it (docs/DEPLOY.md)"

dev-undeploy-release:
	$(DEV_HELM) uninstall $(DEV_RELEASE) --ignore-not-found --wait

dev-undeploy-model-stand-in:
	$(DEV_HELM) uninstall $(DEV_MODEL_STAND_IN_RELEASE) --ignore-not-found --wait

dev-undeploy-openfga:
	$(DEV_HELM) uninstall $(DEV_OPENFGA_RELEASE) --ignore-not-found --wait

# The claim with the release: the passwords are made again at the next install, and the server takes them only when it
# initialises an empty data directory.
dev-undeploy-postgres:
	$(DEV_HELM) uninstall $(DEV_POSTGRES_RELEASE) --ignore-not-found --wait
	kubectl --namespace $(DEV_NAMESPACE) delete persistentvolumeclaim data-$(DEV_POSTGRES_RELEASE)-0 --ignore-not-found --wait

# The namespace last.
dev-undeploy-namespace:
	kubectl delete namespace $(DEV_NAMESPACE) --ignore-not-found --wait

claude-bootstrap:
	@command -v claude  >/dev/null 2>&1 || { echo "  !! claude CLI not found — install Claude Code first"; exit 1; }
	@command -v bunx    >/dev/null 2>&1 || { echo "  !! bunx not found — install bun first (https://bun.sh)"; exit 1; }
	@echo "==> Svelte MCP server (local scope)..."
	@claude mcp add -t stdio -s local svelte -- bunx -y @sveltejs/mcp || echo "    (already installed — skipping)"
	@echo "==> Marketplaces and plugins .claude/settings.json names (scripts/claude_bootstrap.py)..."
	@uv run python scripts/claude_bootstrap.py
