// The workbench's Dagger module: every image and every gate runs through it, locally and in CI alike.
//
//	dagger call image --name=<stem>     build .docker/<stem>.dockerfile from the repository root
//	dagger call lint --sjobod-contract-source=<Sjöbod's git URL>
//	                                    the forbidden names, ruff (check and format), ty, and the vendored Sjöbod contract
//	                                    against Sjöbod's main
//	dagger call test                    the offline Python suite (-m "not e2e")
//	dagger call frontend-check          the frontend workspace's check, lint, fmt:check, vitest and knip
//	dagger call app-end-to-end          the app's Playwright suite on the built app, behind its edge and mocks
//	dagger call alert-rules             the chart's alert rules: valid, each firing and quiet on synthetic series
//	dagger call fga-test                the authorization model: valid, its own tests green, model.json its compiled form
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"time"

	"dagger/workbench/internal/dagger"
)

type Workbench struct{}

const (
	// The uv image the dockerfiles' builder stages use, pinned by digest.
	UvImage = "ghcr.io/astral-sh/uv:python3.13-trixie-slim@sha256:c6596cb2d83b5631eadfed47fc0e764ff04410627982464a773739d93a8a23a6"
	// The bun the frontend workspace's lock was written by.
	BunImage = "oven/bun:1.5.0"
	// The browsers the app's Playwright suite runs in: Microsoft's image for the @playwright/test the lock resolves
	// (1.66.0), so the browser revision is the one the runner expects. Pinned by digest.
	PlaywrightImage = "mcr.microsoft.com/playwright:v1.66.0-noble@sha256:34fd38488e4367bb217f88795119f8f07eb2822ee8684d7f24d3430945319bbe"
	// The OpenFGA server the offline suite asserts authorization outcomes against (tests/openfga.py), and its CLI for the
	// model's own tests. `make openfga` exports the server binary from the same image for a developer box.
	OpenfgaImage = "openfga/openfga:v1.23.1"
	FgaCliImage  = "openfga/cli:v0.6.4"
	// The PostgreSQL the annotator's state runs on in the offline suite (tests/postgres.py) and the local stack: its
	// server tree, assembled in the image by scripts/postgres-server.sh. `make postgres` exports the same tree for a
	// developer box. The major matches the development PostgreSQL (`deploy/fixtures/postgres`).
	PostgresImage = "postgres:17.6-bookworm"
	// The secret store the suite signs media links and issues database logins against (tests/openbao.py): the OpenBao
	// the platform's development stand-in runs (Sjöbod's deploy/fixtures/openbao). `make openbao` exports its binary.
	OpenbaoImage = "openbao/openbao:2.7.4@sha256:6e7c059d654591ae0bc342e9d86d7f8e8c63ecc3353d1b7ea9087da302969908"
	// The object store an export writes to, with its STS taking the suite's ServiceAccount tokens (tests/rustfs.py):
	// the RustFS Sjöbod's development store runs (Sjöbod's deploy/fixtures/rustfs). `make rustfs` exports its binary, a
	// static build that runs on the host.
	RustfsImage = "rustfs/rustfs:1.0.7@sha256:69bd3c4d8d79b74723bfd68c9fbd9085155d4d4b44a5a136d87502f3075cc68c"
	// promtool, which tests the alert rules (tests/alerts/rules_test.yml): the Prometheus Sjöbod tests its own with.
	PrometheusImage = "prom/prometheus:v2.55.1@sha256:2659f4c2ebb718e7695cb9b25ffa7d6be64db013daba13e05c875451cf51b0d3"
	// Where the workbench's authorization model lives in the source tree.
	authModelDir = "packages/workbench/src/workbench/governed/auth"
)

// Image builds .docker/<name>.dockerfile with the repository root as its context.
func (m *Workbench) Image(
	// +ignore=["**/.venv", ".git", "**/node_modules", "**/.svelte-kit", "**/e2e", "**/test-results",
	//          "**/build", "**/.pytest_cache", "**/__pycache__", "**/.ruff_cache"]
	// +defaultPath="/"
	src *dagger.Directory,
	// Dockerfile stem under .docker/.
	name string,
	// Extra build args as KEY=VALUE.
	// +optional
	buildArg []string,
	// The platform to build for; the engine's own by default.
	// +optional
	platform dagger.Platform,
) *dagger.Container {
	var args []dagger.BuildArg
	for _, kv := range buildArg {
		k, v, _ := strings.Cut(kv, "=")
		args = append(args, dagger.BuildArg{Name: k, Value: v})
	}
	return src.DockerBuild(dagger.DirectoryDockerBuildOpts{
		Dockerfile: fmt.Sprintf(".docker/%s.dockerfile", name),
		BuildArgs:  args,
		Platform:   platform,
	})
}

// python is the workspace synced from the root lock, dev group included.
func (m *Workbench) python(src *dagger.Directory) *dagger.Container {
	return dag.Container().From(UvImage).
		WithMountedCache("/root/.cache/uv", dag.CacheVolume("workbench-uv")).
		WithEnvVariable("UV_LINK_MODE", "copy").
		WithEnvVariable("UV_PROJECT_ENVIRONMENT", "/opt/venv").
		// git: the forbidden-names check lists the files through it, and the Sjöbod contract check and its tests read Sjöbod's
		// repository through it, over HTTPS (ca-certificates). make: the suite runs `make local` to see it refuse a port in
		// use (tests/deploy). Every locked package installs from a wheel on linux aarch64 and x86_64, so no compiler.
		WithMountedCache("/var/cache/apt", dag.CacheVolume("workbench-apt")).
		WithExec([]string{"apt-get", "update"}).
		WithExec([]string{"apt-get", "install", "-y", "--no-install-recommends", "ca-certificates", "git", "make"}).
		WithDirectory("/src", src).
		WithWorkdir("/src").
		WithExec([]string{"uv", "sync", "--frozen", "--all-packages"})
}

// Lint runs ruff (check and format --check), the import contracts and ty over the Python workspace, then compares the
// vendored Sjöbod contract (docs/sjobod) with Sjöbod's current one (scripts/sjobod_contract.py). The container reaches no cluster,
// so it reads Sjöbod's main, from the git URL sjobodContractSource names: git does not name Sjöbod's repository, so the
// caller does (CI from its own server and owner; a host from its own settings). Left empty, the contract check fails
// saying so. The function is never cached, and the time it is read at is part of the step, so the comparison runs on
// every call and is never answered from a cache of an earlier one.
//
// It runs the forbidden-names check (scripts/forbidden_names.py) first, as `make lint` and the pre-commit hook do.
//
// +cache="never"
func (m *Workbench) Lint(
	ctx context.Context,
	// +ignore=["**/.venv", ".git", "**/node_modules", "**/.svelte-kit", "**/__pycache__", "**/.ruff_cache"]
	// +defaultPath="/"
	src *dagger.Directory,
	// Sjöbod's repository as a git URL (SJOBOD_CONTRACT_SOURCE).
	// +optional
	sjobodContractSource string,
) (string, error) {
	return m.python(src).
		// The forbidden names list the files of a repository made here: the source leaves .git out, so every file the
		// ignore above and .gitignore keep is an untracked one of it.
		WithExec([]string{"git", "init", "--quiet"}).
		WithExec([]string{"uv", "run", "--frozen", "python", "scripts/forbidden_names.py"}).
		WithExec([]string{"uv", "run", "--frozen", "ruff", "check", "."}).
		WithExec([]string{"uv", "run", "--frozen", "ruff", "format", "--check", "."}).
		WithExec([]string{"uv", "run", "--frozen", "lint-imports"}).
		WithExec([]string{"uv", "run", "--frozen", "ty", "check"}).
		WithEnvVariable("SJOBOD_CONTRACT_SOURCE", sjobodContractSource).
		WithEnvVariable("SJOBOD_CONTRACT_READ_AT", time.Now().UTC().Format(time.RFC3339Nano)).
		WithExec([]string{"uv", "run", "--frozen", "python", "scripts/sjobod_contract.py"}).
		Stdout(ctx)
}

// Test runs the offline Python suite: every member's tests/, live suites deselected.
func (m *Workbench) Test(
	ctx context.Context,
	// +ignore=["**/.venv", ".git", "**/node_modules", "**/.svelte-kit", "**/__pycache__", "**/.pytest_cache", ".localbin"]
	// +defaultPath="/"
	src *dagger.Directory,
	// +optional
	// +default="8"
	workers string,
) (string, error) {
	// PostgreSQL refuses to run as root, so the suite runs as a user of its own, on the synced environment.
	return m.python(src).
		WithFile("/usr/local/bin/openfga", dag.Container().From(OpenfgaImage).File("/openfga")).
		WithFile("/usr/local/bin/bao", dag.Container().From(OpenbaoImage).File("/usr/bin/bao")).
		WithFile("/usr/local/bin/rustfs", dag.Container().From(RustfsImage).File("/usr/bin/rustfs")).
		WithDirectory("/opt/postgres", m.postgresServer(src.File("scripts/postgres-server.sh"))).
		WithEnvVariable("WORKBENCH_POSTGRES_DIR", "/opt/postgres").
		WithExec([]string{"useradd", "--create-home", "tester"}).
		WithExec([]string{"chown", "-R", "tester", "/src"}).
		WithUser("tester").
		WithEnvVariable("PYTHONDONTWRITEBYTECODE", "1").
		WithExec([]string{"/opt/venv/bin/python", "-m", "pytest", "-m", "not e2e", "-n", workers, "--dist", "loadgroup", "-q",
			"-p", "no:cacheprovider"}).
		Stdout(ctx)
}

// postgresServer is the relocatable PostgreSQL server tree the pinned image yields (scripts/postgres-server.sh).
func (m *Workbench) postgresServer(script *dagger.File) *dagger.Directory {
	return dag.Container().From(PostgresImage).
		WithFile("/postgres-server.sh", script).
		WithExec([]string{"sh", "/postgres-server.sh"}).
		Directory("/out")
}

// FrontendCheck runs the frontend workspace's check, lint, fmt:check, vitest (every member's, the app's included) and
// knip over the whole JS graph.
func (m *Workbench) FrontendCheck(
	ctx context.Context,
	// +ignore=["**/node_modules", "**/.svelte-kit", "**/build", "**/test-results", ".git", "**/.venv"]
	// +defaultPath="/"
	src *dagger.Directory,
) (string, error) {
	return dag.Container().From(BunImage).
		WithMountedCache("/root/.bun/install/cache", dag.CacheVolume("workbench-bun")).
		WithDirectory("/src", src).
		WithWorkdir("/src/frontend").
		WithExec([]string{"bun", "install", "--frozen-lockfile"}).
		WithExec([]string{"bun", "run", "check"}).
		WithExec([]string{"bun", "run", "lint"}).
		WithExec([]string{"bun", "run", "fmt:check"}).
		WithExec([]string{"bun", "run", "test"}).
		WithExec([]string{"bun", "run", "knip"}).
		Stdout(ctx)
}

// AppEndToEnd runs the app's Playwright suite (frontend/app/e2e) on the BUILT app, behind `edge.ts` with its mock issuer
// and services, in Microsoft's Playwright image with the workspace's bun beside it. The suite's test films are written
// for it by `films`, beside the stamp the suite's global set-up checks (`frontend/app/e2e/global-setup.ts`). With
// neither spec nor grep the whole suite runs; on a host, run it through `make dagger-e2e`, which holds the host's one
// Playwright lock around it.
func (m *Workbench) AppEndToEnd(
	ctx context.Context,
	// +ignore=["**/node_modules", "**/.svelte-kit", "**/build", "**/test-results", ".git", "**/.venv", "frontend/app/e2e/films", "frontend/app/e2e/atlas-table", "frontend/app/e2e/graph-tables"]
	// +defaultPath="/"
	src *dagger.Directory,
	// Spec files to run, separated by spaces, each a path or a file name as playwright test matches its arguments.
	// +optional
	spec string,
	// The titles to run, a regular expression (playwright test's -g).
	// +optional
	grep string,
) (string, error) {
	run := append([]string{"bun", "--cwd=app", "run", "test:e2e"}, strings.Fields(spec)...)
	if grep != "" {
		run = append(run, "-g", grep)
	}
	return dag.Container().From(PlaywrightImage).
		WithFile("/usr/local/bin/bun", dag.Container().From(BunImage).File("/usr/local/bin/bun")).
		WithMountedCache("/root/.bun/install/cache", dag.CacheVolume("workbench-bun")).
		WithDirectory("/src", src).
		WithDirectory("/src/frontend/app/e2e/films", m.films(src)).
		WithWorkdir("/src/frontend").
		WithExec([]string{"bun", "install", "--frozen-lockfile"}).
		WithEnvVariable("CI", "1").
		WithServiceBinding("atlas", m.example(src, 8090, "examples/atlas/serve.sh", "/tmp/atlas", "8090", "--whole", "100000")).
		WithEnvVariable("ATLAS_APP", "http://atlas:8090").
		WithServiceBinding("graph", m.example(src, 8091, "examples/graph/serve.sh", "/tmp/ships", "8091")).
		WithEnvVariable("GRAPH_APP", "http://graph:8091").
		WithExec(run).
		Stdout(ctx)
}

// example is the server of an example app (`examples/*/app.py`) the browser suite reads that app on, over the tables its
// script writes first. The suite's container has no Python, so it reaches this one by name; it is started with what the
// suite gives its own (`frontend/app/playwright.config.ts`). Its inputs are the Python workspace's own files, so a change of
// the frontend starts it from Dagger's cache.
func (m *Workbench) example(src *dagger.Directory, port int, serve ...string) *dagger.Service {
	inputs := dag.Directory().WithDirectory("/", src, dagger.DirectoryWithDirectoryOpts{
		Include: []string{"pyproject.toml", "uv.lock", "examples", "packages", "services/*/pyproject.toml"},
	})
	return dag.Container().From(UvImage).
		WithMountedCache("/root/.cache/uv", dag.CacheVolume("workbench-uv")).
		WithEnvVariable("UV_LINK_MODE", "copy").
		WithEnvVariable("UV_PROJECT_ENVIRONMENT", "/opt/venv").
		WithDirectory("/src", inputs).
		WithWorkdir("/src").
		WithExposedPort(port).
		AsService(dagger.ContainerAsServiceOpts{
			Args: append(append([]string{"bash"}, serve...), "--host", "0.0.0.0"),
		})
}

// films are the browser suite's test films (`scripts/test_films.py`), written by PyAV in a container synced with the
// lock's `films` group alone. Its inputs are the script and the workspace's manifests and lock, so the step is answered
// from Dagger's cache until one of them changes, and the films are never kept in git.
func (m *Workbench) films(src *dagger.Directory) *dagger.Directory {
	inputs := dag.Directory().WithDirectory("/", src, dagger.DirectoryWithDirectoryOpts{
		Include: []string{"pyproject.toml", "uv.lock", "scripts/test_films.py", "packages/*/pyproject.toml", "services/*/pyproject.toml"},
	})
	return dag.Container().From(UvImage).
		WithMountedCache("/root/.cache/uv", dag.CacheVolume("workbench-uv")).
		WithEnvVariable("UV_LINK_MODE", "copy").
		WithEnvVariable("UV_PROJECT_ENVIRONMENT", "/opt/films").
		WithDirectory("/src", inputs).
		WithWorkdir("/src").
		WithExec([]string{"uv", "sync", "--frozen", "--only-group", "films"}).
		WithExec([]string{"uv", "run", "--frozen", "--no-sync", "python", "scripts/test_films.py", "/out"}).
		Directory("/out")
}

// AlertRules checks the chart's alert rules with promtool and runs their tests, each rule firing and quiet.
func (m *Workbench) AlertRules(
	ctx context.Context,
	// +ignore=["**", "!chart/files/alerts/**", "!tests/alerts/**"]
	// +defaultPath="/"
	src *dagger.Directory,
) (string, error) {
	return dag.Container().From(PrometheusImage).
		WithDirectory("/rules", src.Directory("chart/files/alerts")).
		WithDirectory("/tests", src.Directory("tests/alerts")).
		WithExec([]string{"promtool", "check", "rules", "--lint=all", "--lint-fatal", "/rules/rules.yml"}).
		WithExec([]string{"promtool", "test", "rules", "/tests/rules_test.yml"}).
		Stdout(ctx)
}

// FgaTest validates the authorization model, runs its own tests (model.fga.yaml), and refuses a model.json that is not
// the model's compiled form, so the model the services load is the one the tests judged.
func (m *Workbench) FgaTest(
	ctx context.Context,
	// +ignore=["**", "!packages/workbench/src/workbench/governed/auth/**"]
	// +defaultPath="/"
	src *dagger.Directory,
) (string, error) {
	cli := dag.Container().From(FgaCliImage).
		WithDirectory("/auth", src.Directory(authModelDir)).
		WithWorkdir("/auth")
	validated, err := cli.WithExec([]string{"/fga", "model", "validate", "--file", "model.fga"}).Stdout(ctx)
	if err != nil {
		return "", err
	}
	var validity struct {
		IsValid bool `json:"is_valid"`
	}
	if err := json.Unmarshal([]byte(validated), &validity); err != nil || !validity.IsValid {
		return "", fmt.Errorf("model.fga is not valid: %s", validated)
	}
	tested, err := cli.WithExec([]string{"/fga", "model", "test", "--tests", "model.fga.yaml"}).Stdout(ctx)
	if err != nil {
		return "", err
	}
	compiled, err := cli.WithExec([]string{"/fga", "model", "transform", "--file", "model.fga"}).Stdout(ctx)
	if err != nil {
		return "", err
	}
	carried, err := src.File(authModelDir + "/model.json").Contents(ctx)
	if err != nil {
		return "", err
	}
	var want, got any
	if err := json.Unmarshal([]byte(compiled), &want); err != nil {
		return "", err
	}
	if err := json.Unmarshal([]byte(carried), &got); err != nil {
		return "", err
	}
	if !reflect.DeepEqual(want, got) {
		return "", fmt.Errorf("model.json is not model.fga's compiled form: run `make fga-model`")
	}
	return tested, nil
}
