# Deploying the workbench

The workbench is one Helm chart, `chart/`: the app, the annotator, the viewer and search, and the job that
writes the workbench's authorization model. Everything it relies on and does not render is named by reference: the
identity provider, an OpenFGA, the PostgreSQL the annotator keeps its state on, the sources it reads, the Gateway, the
secrets. Every object is named from the release (`<release>-annotator`, `<release>-viewer`, `<release>-search`,
`<release>-app`).

Prerequisites on any cluster: the Gateway API with a Gateway the routes attach to, a PostgreSQL the release is
given by address (`state`, ADR 0036; the chart renders no database and needs no operator), and, for the development
secrets only, the External Secrets Operator's `Password` generator (`generators.external-secrets.io/v1alpha1`). Give
the release a namespace of its own: its policies select only its own pods, and the development PostgreSQL admits
every pod of its namespace.

## The development cluster

The development estate is Sjöbod's k3s: Sjöbod in `default`, its Dex fixture (`dex`), Traefik's Gateway `traefik-gateway`
in `kube-system`, the registry the node pulls from as `localhost:5000`. The workbench goes beside it, in the namespace
`workbench`, at `http://workbench.localhost:8080` through the port-forward to the Gateway that also serves Sjöbod's console
at `http://localhost:8080`.

```bash
make deploy-dev          # every step below, in order; each is safe to run again
```

| Step | What it does on the cluster | Undo |
| --- | --- | --- |
| `make dev-images` | builds `media`, `derive`, `demo`, `annotator` and `frontend` through Dagger (the shared engine) and publishes them as `workbench-media`, `workbench-derive`, `workbench-demo`, `workbench-annotator`, `workbench-app` tagged with the commit (`git rev-parse --short=12 HEAD`) to `172.17.0.1:5000`; refuses a dirty tree | the tags stay in the registry until Sjöbod's `make registry-gc` |
| `make dev-postgres` | release `workbench-postgres` (`deploy/fixtures/postgres`) in `workbench`, creating the namespace: one PostgreSQL 17 standing in for a platform's (it needs the External Secrets Operator), with OpenFGA's database and login (its password the secret store's, below), and the annotator's database, owned by its base role `annotator_migrator`, with the base roles `annotator` (which requests act as) and `descriptor_reader`, all three logging in as nobody, and the issuer `workbench_issuer` the secret store logs in as, created by its provisioning Job with the password the store keeps (`deploy/openbao-client.yaml`); and a certificate of its own so clients verify it (`<release>-ca`); only the namespace's pods and the store reach it, over TLS | `make dev-undeploy-postgres`, which removes the claim too: the passwords are made again at the next install, and the server takes them only on an empty data directory |
| `make dev-openfga` | release `workbench-openfga` (`deploy/fixtures/openfga`) in `workbench`: OpenFGA v1.23.1 on the database `openfga` of that PostgreSQL as the user `openfga`, whose password the secret store rotates as a static role (`clients/workbench/database/static-creds/openfga`, every hour and on each start of the store) and the pod's sidecar writes to the password file OpenFGA reads at every new connection (`chart/files/pgpass.sh`), read one second past each rotation and every 30 s, with no restart; one replica (each pod migrates the schema at its start, and OpenFGA's migrate takes no lock), rolled with a surge of one so the old pod serves until the new one has read the password, admitting only a token the cluster's ServiceAccount issuer signed for `workbench-openfga` whose subject is on its allow-list (the release's annotator, viewer, search and model writer), and its issuer mirror (`workbench-openfga-issuer-mirror`, the media image at the commit running `scripts/issuer_mirror.py`), through which it reads the cluster's keys. Its config is one file (`chart/files/config.yaml`), which the suite also starts OpenFGA on; a changed one rolls the server. Its policies admit only the release's annotator, viewer and search pods (and the model writer) to the HTTP API (not gRPC 8081 or metrics 2112), and only the server and the workbench's `derive` to the mirror, whose egress is DNS and the API server | `make dev-undeploy-openfga`, whose pre-delete hook sets the `openfga` login's password to NULL (`chart/templates/retire-login.yaml`): the store's static role leaves the login and its last password when its entry is removed, so this runs first |
| `make dev-model-stand-in` | release `workbench-model-stand-in` (`deploy/fixtures/model-stand-in`) in `workbench`: the annotator's image at the commit, run as the stand-in model endpoint (`python -m annotator.model_endpoint.stand_in`), which speaks the model protocol and holds no model; `deploy/values-dev.yaml` names it as `models.endpoint.url` | `make dev-undeploy-model-stand-in` |
| `make dev-release` | release `workbench` from `chart/` with `deploy/values-dev.yaml` and the commit's image tags (`--reset-values`, nothing read back from a release): first its hooks, the model writer job and the annotator's migration Job (`workbench-annotator-migrate`, which applies the schema as `annotator_migrator` on a login the store issues it, and whose failure fails the release before any pod rolls), then the four workloads, the HTTPRoutes under `workbench.localhost`, the NetworkPolicies and the demo source (below); nothing of the lakehouse's (§ What the workbench needs from a lakehouse) | `make dev-undeploy-release` (the demo claim stays, until the namespace goes; nothing in the lakehouse changes, its tenant there being the estate's to remove) |
| `make dev-readback` | waits for every Deployment and the PostgreSQL fixture in `workbench` and asks the Gateway for the app's `/config.json` under `workbench.localhost` | none needed |

`make undeploy-dev` uninstalls the releases and deletes the namespace, the claim the databases are kept on included. It leaves
the images in the registry, what the lakehouse's install carries for the workbench (below), and everything the
workbench holds in the lakehouse, none of which is the release's to remove: the eleven resources of
`deploy/lakehouse-tenant.yaml` in `default`, and with them the project, both warehouses with their data (every table a
publish wrote among it, each its owner's to drop at the catalog's drop door) and all eight grants. The grants to
`kubernetes~system:serviceaccount:workbench:workbench-*` outlive the ServiceAccounts they name: the catalog checks no
principal's existence, so a ServiceAccount of that name made later would hold them. They stand until the estate's
administrator runs `kubectl delete -f deploy/lakehouse-tenant.yaml`, on which the operator revokes each grant its
declaration wrote (one it found standing, granted at a door, the catalog leaves) and releases the project and the
warehouses to their doors, keeping their data (`deletionPolicy: Retain`, the definitions' default).

**What the workbench asks of the lakehouse's estate is declared here.** Nothing in this repository writes to Dex, to the
catalog or to the secret store, and the workbench's release declares nothing in the lakehouse: it is a client there,
and a client never grants itself access. What it asks is four files the estate's administrator admits by handing them
to Sjöbod's installs, three of values, each for one of Sjöbod's releases, and one of the lakehouse's own resources:

- `deploy/dex-client.yaml`, for Sjöbod's Dex fixture: the public client `workbench-app` (PKCE, redirect
  `http://workbench.localhost:8080/auth/callback`, and its CORS origin `http://workbench.localhost:8080`), the
  development-only test client `workbench-dev-live-suite` with `trustedPeers: [workbench-dev-live-suite]` on
  `workbench-app` (the live suite, below), and the public reader client `workbench-reader`. The test client's secret is
  a literal in that file, because the fixture takes a confidential client's secret only as a literal: a development
  value, and a platform's IdP registers neither the test client nor the peer. No workbench service holds a client
  there: each presents its pod's projected ServiceAccount token (§ Credentials).
- `deploy/lakehouse-client.yaml`, for Sjöbod's own release: the export bucket `workbench-exports` its object store
  provisions, and the canned policy the annotator's ServiceAccount is handed keys under there (the chart's `exports`,
  ADR 0039).
- `deploy/lakehouse-tenant.yaml`, for Sjöbod's `make k3s-tenants`: the workbench's project, its two warehouses and the
  grants its pods and the demo's readers hold, as the lakehouse's resources (`sjobod.dev/v1alpha1`) in the namespace
  Sjöbod's operator declares the estate's own tenants from (`default`). The operator's install is handed nothing of the
  workbench's and watches no namespace of it (§ What the workbench needs from a lakehouse).
- `deploy/openbao-client.yaml`, for Sjöbod's `openbao` fixture (Sjöbod's docs/OPERATORS.md § 10): the workbench's objects in
  the secret store, all under `clients/workbench/` (§ Credentials): a login role per pod that asks the store for
  anything (the annotator, the annotator's migration Job, the viewer, search, and the PostgreSQL fixture's provisioning Job), a policy per need, the
  database engine with its connection to the fixture's `annotator` database as the issuer `workbench_issuer` and a login
  role per base role, the static role `openfga` (the development OpenFGA's one login, whose password the store rotates
  hourly), and the transit key `media-links`, rotated every 30 days. The connection verifies the server against the
  fixture's CA (`caFrom`), which the store copies once `make dev-postgres` has granted it the read. The store generates
  and keeps the issuer's password; the fixture's provisioning Job reads it and creates the issuer with it (`make
  dev-postgres` runs after this file is carried, or its Job fails until it is). Until the Job has created the issuer and
  the `openfga` login, the store's seed reports the static role unconverged and writes it on a later pass.

  **A new, empty database under a store that lives on** (only the fixture's volume was replaced) needs two acts of the
  estate's administrator after `make dev-postgres`, or OpenFGA does not start and `make dev-openfga` ends at its limit.
  A new estate, whose store is new too, needs neither past the first copy of the CA:

  1. The store's copy of the fixture's CA is the old database's until its next round (10 minutes), though it says
     `SecretSynced`: ask for it with `kubectl -n <its namespace> annotate
     --overwrite externalsecret <the copy> external-secrets.io/force-sync=<now>`.
  2. The store holds the static role `openfga` as set and changes its password at the next hourly rotation only, so the
     new login has none ("User openfga has no password assigned"): `bao write -f
     clients/workbench/database/rotate-role/openfga` sets it.

  **Moving an estate from the leased `openfga` role to the static one** (an estate installed before this file declared
  `staticRoles`) runs in this order, so OpenFGA is refused new connections for seconds, not minutes:

  1. `make dev-postgres`: the RoleBinding the store's CA copy needs, and the `openfga` login with no expiry (the last
     leased read left one, which would end every password the store sets).
  2. `make dev-openfga` without its wait (`helm upgrade --install … --reset-values --set-string mirror.image.tag=<tag>`,
     no `--wait`): `RollingUpdate` keeps the old pod serving while the new pod's sidecar retries `static-creds` every
     5 s. The sidecar's startup probe allows 120 s; past it the sidecar restarts with a growing back-off, so run step 3
     within two minutes.
  3. Sjöbod's `make k3s-up` with this file, at once: the seed deletes the leased role (its revocation is `SELECT 1`, so no
     password changes) and writes the static one, which sets a new password. From that write the old pod's new
     connections are refused (its open ones go on, at most 10 minutes); the new pod reads the password within 5 s,
     turns ready, and replaces it.

  **Removing the entry** does not end OpenFGA's login: the store deletes its static role and leaves the login with the
  last password it set and no expiry. So `make dev-undeploy-openfga` comes first: its pre-delete hook
  (`templates/retire-login.yaml`) reads that password and, as the login, sets it to NULL (`files/retire-login.sql`).
  Then the entry is removed (within the hour, or the store's next rotation sets a password only the store holds).
  `make dev-undeploy-postgres` removes the login with the database.

  **Moving an estate from the annotator applying its own schema to the migration Job** (an estate whose annotator's
  database the request role owns) runs in this order:

  1. Sjöbod's `make k3s-up` with this file: the login role `migrate`, its policy and the database role `migrator`, which
     names `annotator_migrator` before it exists (the store checks a creation statement only when it issues a login).
  2. `make dev-postgres`: the base role `annotator_migrator`, the database given to it, and `TEMPORARY` revoked from
     `PUBLIC`. From here an annotator pod of the image before revisions that starts (a restart, a reschedule) crash-loops
     on `permission denied for schema public`, since it applies its schema at start as `annotator`, which now may create
     nothing; the pods already running go on serving.
  3. `make dev-release`, at once: the migration Job takes over what `annotator` owns, brings the database to its image's
     revision, and only then do the new pods roll.

  A first install runs the same three steps; with no pod before step 3 there is no window.

```bash
# in Sjöbod's checkout: three lists of values files, appended after Sjöbod's own
make k3s-up K3S_DEX_EXTRA_VALUES=<workbench checkout>/deploy/dex-client.yaml \
            K3S_EXTRA_VALUES=<workbench checkout>/deploy/lakehouse-client.yaml \
            K3S_OPENBAO_EXTRA_VALUES=<workbench checkout>/deploy/openbao-client.yaml
# Sjöbod's resource definitions and its operator, which `k3s-up` does not install; handed nothing of the workbench's
make k3s-operator
# the workbench's tenant, by an absolute path or one relative to Sjöbod's checkout
make k3s-tenants K3S_TENANTS=<workbench checkout>/deploy/lakehouse-tenant.yaml
```

On a first install the tenant is applied before the first `make deploy-dev`: the demo loader waits
`demo.lakehouse.waitSeconds` for its warehouse and its grant and then fails, which fails `make dev-release`. Applying
it first is safe for the grants: one to a ServiceAccount that does not exist yet reports `Ready` (the catalog checks no
principal's existence), and namespace `workbench` need not exist.

Each value is a map keyed by name (a client id, a bucket's client), so the values files merge with Sjöbod's own and with
any other repository's. Every `make k3s-up` composes the estate from the files it is given: one run without a variable
drops what that file declared (the clients go, where the run installs the Dex fixture, as it does by default; the
store's policy goes at its next provisioning), until a run with it. `make k3s-tenants` applies the files it is given
and waits until each resource is `Ready`; it removes nothing, so the workbench's file is named alone, and a run with
Sjöbod's own files leaves the workbench's resources as they stand. The files are read from the checkout the variables name, so that checkout is kept on `main`.

### What the workbench needs from a lakehouse

The workbench is a client of a Sjöbod lakehouse and declares nothing in it: its chart renders no resource of the
lakehouse's, and its pods hold only what the lakehouse's administrator grants them. This is the whole of what a
deployment asks, each pod named as the lakehouse names its projected ServiceAccount token,
`kubernetes~system:serviceaccount:<namespace>:<release>-<account>` (Sjöbod's `catalog/api/security.py`; the catalog's
`GET /management/v1/me` on such a token reads it back):

| What | For whom | Why |
| --- | --- | --- |
| A project to hold the workbench's warehouses, with a person as its admin | the platform's own administrator | a pod owns nothing it creates (Sjöbod's `object_grants.py`: a machine's create seeds no owner), so the namespaces and tables a publish and the demo loader create are administered through the project alone: with no person as admin, nobody could read or grant on `<publish warehouse>$<organisation>` |
| The publish warehouse in that project (the chart's `publish.warehouse`, `annotations` by default) | | every publish lands in it, each organisation's in its own namespace of it, which the publish creates |
| `writer` on the publish warehouse, and on nothing else | the annotator, `…:<release>-annotator` | it writes every publish as itself, after its own `can_publish` check, naming the person in the commit |
| `reader` on each warehouse a project's items come from | the annotator, `…:<release>-annotator` | a publish names the tables its items were read from as its inputs, which the lakehouse takes only from a writer that may read them; a publish naming one it may not read is refused before it writes, saying which |
| `reader` on each warehouse whose datasets are shown | the viewer, `…:<release>-viewer` | it reads the one cell a signed media link names as itself; without it every picture and recording of that warehouse fails to load |
| Development only: the demo's warehouse in that project (the first segment of `demo.lakehouse.namespace`), apart from the publish warehouse | | so the loader's `writer` reaches no published labels and the annotator's no demo data |
| Development only: `writer` on the demo's warehouse | the demo loader's Job, `…:<release>-demo-load` | it creates the demo's namespaces and tables (§ The demo in the lakehouse) |
| Development only: `reader` on the demo's warehouse | the development people who are to see it | a fixture; the workbench asks nothing for people anywhere else |

Nothing is asked for people: a person's reads are made as the person, on grants their project's administrator makes at
the catalog's doors. The workbench's pods hold no grant on any other warehouse: a signed media link to a dataset
elsewhere fails to load, and a publish whose items come from elsewhere is refused, until that warehouse's administrator
grants the pod `reader`. A grant made after the release is applied needs no restart: each pod presents its token at
every call, and the demo loader waits for its warehouse and its grant (`demo.lakehouse.waitSeconds`).

**Where the claims live.** On a platform they are tenant claims in the estate's own GitOps repository (the Sjöbod
operator's `sjobod.dev/v1alpha1` resources, Sjöbod's ADR 0235, or whatever the platform declares its lakehouse by), written
from the table above, in neither product's chart: the lakehouse's files name no client, and the client's release may
not grant itself. The development estate has no such repository, so its instance of the table is one file here,
`deploy/lakehouse-tenant.yaml`, which the estate's administrator admits by applying it with Sjöbod's own target
(`make k3s-tenants`, above). Its eleven resources stand in `default`, the namespace of the estate's operator release,
which may declare any id (Sjöbod's dev values list nothing under `watchNamespaces`) and where Sjöbod's own tenants stand
under other names; a reference names only a resource of its own namespace, so the grants stand beside the project and
warehouses they name:

| Resource | What the catalog holds |
| --- | --- |
| LakehouseProject `workbench` | the project `workbench`, adopted (`adopt: true`) with its data, administered by the dev Dex's alice (`admins: [dex~08a8684b-db88-4b73-90a9-3cd1661f5466]`) |
| LakehouseWarehouse `annotations` | the publish warehouse (bucket `annotations`), adopted |
| LakehouseWarehouse `workbench-demo` | the demo's warehouse (bucket `workbench-demo`), adopted |
| LakehouseGrant `workbench-annotator-publishes-annotations` | `writer` on `annotations` for `kubernetes~system:serviceaccount:workbench:workbench-annotator` |
| LakehouseGrant `workbench-annotator-reads-demo` | `reader` on `workbench-demo` for `kubernetes~system:serviceaccount:workbench:workbench-annotator` |
| LakehouseGrant `workbench-viewer-reads-demo` | `reader` on `workbench-demo` for `kubernetes~system:serviceaccount:workbench:workbench-viewer` |
| LakehouseGrant `workbench-demo-load-writes-demo` | `writer` on `workbench-demo` for `kubernetes~system:serviceaccount:workbench:workbench-demo-load` |
| LakehouseGrant `workbench-demo-reader-alice`, `-bob`, `-carol`, `-dave` | `reader` on `workbench-demo` for four of the dev Dex's five people (`dex~08a8684b-db88-4b73-90a9-3cd1661f5466`, `dex~1b6e2f5a-7c4d-4e9b-9f1a-2d3c4b5a6e7f`, `dex~718ae9f8-ab91-403e-a07c-cd1caf667cce`, `dex~a7d3182d-0d75-4ce6-930f-dcb5c0d9f8ad`, each `dex~<userID>` from Sjöbod's `deploy/fixtures/dex/chart/values.yaml`): a development fixture (owner, 2026-12-09). erin is left out, as the `demo` source leaves her out: she is the dev estate's one non-reader, so a refusal can be read back on both sources |

The file names the dev release's pods outright (release `workbench` in namespace `workbench`). `make chart-check` holds
it to the release (`scripts/lakehouse_tenant.py`, each rule shown refusing in `scripts/chart-refusals.sh`): every pod it
names is a ServiceAccount the dev overlay renders, in the release's namespace; a pod is only ever a `reader` or a
`writer`, never an admin; the pods' `writer` grants are exactly the annotator's on the overlay's `publish.warehouse` and
the loader's on the warehouse of `demo.lakehouse.namespace`; the viewer and the annotator hold `reader` on what the
loader fills; every reference names a resource of the file, each name and id once; the file's namespace is not the
release's; and the overlay and a platform's values render no `sjobod.dev` resource.
It reads no resource definition (the workbench vendors none of Sjöbod's): a field the definitions refuse is
found when the file is applied. Read the resources back with
`kubectl -n default get lakehouseprojects,lakehousewarehouses,lakehousegrants`: each `READY` `True`, and a `Conflict`,
`Waiting` or refusal is a condition on the resource, in the catalog's words. Deleting a grant's resource revokes its
grant where the declaration wrote it (the catalog's `access/declared` door says which, `written`); deleting a
project's or warehouse's releases it to its doors with its data (`deletionPolicy: Retain`, the definitions' default).
Both are the estate administrator's acts; `make undeploy-dev` touches none of them.

Sjöbod's own install brings what the lakehouse needs of a platform (its catalog's PostgreSQL database, the secret store's
database secrets engine and the External Secrets Operator's generators that issue the catalog's credentials; § On a
platform) from Sjöbod's fixtures; nothing of it is the workbench's.

### The live lakehouse suite

`make dev-live-suite` runs the annotator's live suite (`services/annotator/tests/live`) against the release and the
lakehouse beside it: a scratch tenant made at the catalog's doors, a project over it in the annotator, a person's label,
a review, a publish into the publish warehouse read back through the catalog with its provenance, and the tenant removed
again (the published table stays: the tenant's admin holds no grant in the publish warehouse). It signs the
Dex fixture's demo people in with the password grant through `workbench-dev-live-suite`, asking for both audiences
(`audience:server:client_id:workbench-app` and `audience:server:client_id:sjobod-lakehouse`), so one token is taken by the
workbench's doors and by the lakehouse; no app client and no lakehouse client can give a script that token. It
publishes as the annotator does, on a token of the annotator's ServiceAccount for the lakehouse's audience
(`kubectl create token workbench-annotator --audience sjobod-catalog --duration 600s`, a TokenRequest the API server signs
and stores nothing of). Every address and credential is derived from `deploy/values-dev.yaml`, `deploy/dex-client.yaml`
and the cluster (`scripts/dev_live_suite.py`: the Services' ClusterIPs, the Gateway's address as `make dev-readback`
reads it); the test client's secret, a literal in git, and the token are handed to the suite as files. Arguments for pytest go in `LIVE_SUITE_ARGS`.
`make sjobod-contract-refresh`, which runs it after vendoring, reads Sjöbod's docs from the repository the checkout names in
`SJOBOD_CONTRACT_SOURCE` (`~/.config/workbench/local.mk`), which a new clone sets before its first `make check`.

It needs the workbench deployed (`make deploy-dev`) and the test client at the lakehouse's Dex, which arrives at the
lakehouse's next Dex fixture deploy with this file (`K3S_DEX_EXTRA_VALUES`, above). That deploy rolls Dex, whose state
is in memory, so it ends every token Dex issued before it: everyone signed in to the app signs in again. Run the suite
after every refresh of the vendored lakehouse contract (`docs/sjobod/`) and whenever the publish path changes.

The development Dex keeps its state in memory, so every restart signs with new keys and every token signed before is
unverifiable. Each service's background refresher reads the issuer's key set every 60 s (`KEY_SET_MAX_AGE_SECONDS`,
`workbench.governed.oidc`), so the viewer, search and the annotator all refuse such a token within about a minute of
the restart. Until a service has read the new set its reads still succeed. The first request naming the old key after
that read asks the issuer once more (the forced read below); a second read running without the key retires it there
(`RETIRE_AFTER_READS`: two reads, because replicas of one issuer can serve different sets for a while, and an issuer
that serves a set without a key it still signs with for two reads running has that key refused until a read holds it
again), so that request is refused 401 and every one after it at once, with no read and no wait (remembered 24 h, at
most 32 per issuer, `RETIRED_KID_SECONDS`, `RETIRED_KIDS_PER_ISSUER`); the next periodic read retires it as well. Where
another token spent the forced read's pace in the last 30 s, that first request is told to come back (503,
`Retry-After`, at most 30 s), which the app waits out. So a person whose page is open sees one prompt to sign in again
on the first read a service refuses, over the page as it was (what the page showed stays behind the prompt), and "Sign
in again" brings them back to the same path, query and hash (the canvas keeps its unsaved edits). A service pod that started after the restart never saw the old key, so it cannot know it was
withdrawn: the old token's first read there asks the issuer once (below) and is refused 401, or, with that read's pace
spent, is told to come back (503, `Retry-After`), which the app waits out at most 3 times and 30 s before the prompt.
Requests never read the issuer themselves: while it cannot be reached, a service goes on with
the last key set it read for up to 300 s from that read (`KEY_SET_STALE_LIMIT_SECONDS`) and then answers 503 at once;
the refresher tries again every 5 s (`FETCH_RETRY_SECONDS`), each attempt given 5 s in all (`FETCH_DEADLINE_SECONDS`;
a read that drips or does not end, in its TLS handshake, its headers or its body, is cut there by a watchdog that
shuts its connection down (the connect itself is bounded per address the issuer's name resolves to, at most what was
left of the deadline for each), and one past 1 MiB, `MAX_DOCUMENT_BYTES`, is cut at the cap; an
issuer that holds one connection open is read on a new one at the next attempt, with at most 2 abandoned reads,
`ABANDONED_READS`, running per issuer). A pod that starts while the issuer is down becomes ready (`/livez` and
`/readyz` read no token), answers 503 for tokens until the refresher's first good read, and recovers on its own. A
person who signs in again right after the restart holds tokens signed by the new key, which a service whose refresher
has not read it yet does not hold: the first such request asks the issuer once (at most once per 30 s,
`UNKNOWN_KID_REFRESH_INTERVAL_SECONDS`), and every such request arriving while that read is in flight, up to 8 per
service (`FORCED_WAITERS`), waits for it at most 5 s and is let in. If that read fails (the issuer still coming up),
the pace was spent by another token, or the read it joined began before the key was published, the request is answered
503 with `Retry-After`, never 401: the app sends the read again after it, and the refresher asks the issuer again after
5 s, so the page recovers without a second prompt. A token is refused 401 for its key only when a read of the issuer
that started after it asked found no such key.

A reload can sign the person in again from the issuer's own login session, with no form (`prompt=none`, ADR 0020,
`app.oidc.silentSignIn`), but only at an issuer that keeps one. Dex keeps one only with its sessions on: they (with
`prompt=none` answered from them, `id_token_hint`, and RP-initiated logout at an `end_session_endpoint`) arrived in
v2.46.0 behind the feature flag `DEX_SESSIONS_ENABLED`, off by default; without it Dex does not act on `prompt=none`
at login (v2.46.1 `server/authflow/login.go:102`) and shows its form on every reload. Sjöbod's dev Dex fixture
(`deploy/fixtures/dex`, Sjöbod's repository, since Sjöbod #848) sets the flag and a `sessions:` block (Dex's defaults:
`cookieName: dex_session`, `absoluteLifetime: 24h`, `validIfNotUsedFor: 1h`; the cookie is `HttpOnly`, `SameSite=Lax`,
on the issuer's path) and passes each client's `postLogoutRedirectURIs` through. So on the dev cluster
`deploy/values-dev.yaml` turns silent sign-in **on**: a reload signs the person in again without the form while
Dex's session lasts, at the address they reloaded. `deploy/dex-client.yaml` names
`postLogoutRedirectURIs: [http://workbench.localhost:8080/]` for `workbench-app`: the app's sign-out uses Dex's
`end_session_endpoint`, and Dex refuses a `post_logout_redirect_uri` its client did not register (an error page, and
the session not ended).

### The demo source

Beside Sjöbod's tables, the development release reads demo data of its own, so the cluster shows something whatever the
lakehouse holds: the corpus, recordings and films `make local` seeds (`demo~demo$corpus`, `demo~demo$recordings`,
`demo~demo$films`), as the source `demo` (`kind: namespace`, a directory catalog). `demo.enabled` renders a
PersistentVolumeClaim `workbench-demo` (k3s's default `local-path` class, 1Gi) and a Job `workbench-demo-seed-<digest>`
that runs `scripts/seed_demo_corpus.py --once` from the demo image into it; the viewer, search and the annotator mount
the claim read-only, and only the Job mounts it writable. The Job is a plain object of the release, named by the digest
of its whole rendered pod template (which a Job cannot change in place), so an upgrade that changes nothing in it leaves
it as it is, and one that changes anything starts a new Job that writes only the demo datasets the volume lacks (each
written dataset has its marker under `.seeded.d/` on the volume) and changes one it holds only in place, by a step of the
seeder's own with a marker of its own, so every item a person's work names is still there. The claim carries
`helm.sh/resource-policy: keep`: an uninstall leaves the data, a reinstall from git adopts it, and only deleting the
claim (or `make undeploy-dev`, which deletes the namespace) seeds again. The corpus holds one large picture beside its
volumes, the 20000 × 14000 chart "Karta af Hamnen och Farleden 1705", wider than the GPU draws in one texture, which the
image stage shows smaller with its note "Shown at … of 20000 × 14000 pixels"; a step of the seeder's own adds it (its
marker `lakehouse-corpus-large-sheet`), so a volume seeded before it gains it in place, and the lakehouse's demo
namespace does not hold it. Each of the corpus's pages, that sheet among them, has a thumbnail beside its picture (at most
800 pixels a side, 8 to 11 KB), which tiles and a project's quick view load in its place; a step of the seeder's own adds the two columns and declares
them (its marker `lakehouse-corpus-thumbnails`). The lakehouse's demo namespace has none, since its loader never adds a
column to a table, so a tile there loads the page's own picture, about 9 KB. The recordings are Swedish speech (`scripts/demo_recordings/README.md` says how it was
made); a volume, or a lakehouse, that holds the steady tones they once were gains the speech in place (the seeder's
marker `lakehouse-recordings-v2`), its rows keeping their ids: regions drawn on the tones then lie over other sound. The
corpus's knowledge graph is a synthetic one, big enough to judge the Graph panel by: 3,000 entities of seven types
(every name made up from syllables, from one fixed seed), 4,968 relationships in communities around a few hubs with long
chains and 24 isolated entities, and 7,901 mentions over the corpus's pages. A step of the seeder's own writes it too
(its marker `lakehouse-corpus-graph-v<n>`, the generator's version, so a new version is written into a volume holding an
earlier one), replacing the graph's entities, relationships and mentions and leaving every table an item is sent from as
it is; the lakehouse's demo namespace holds the definition's ten-entity graph. Its readers are four of the dev Dex's
demo people (alice, bob, carol and dave, as `dex~<user id>`), granted `reader` on `source:demo` by the model writer;
erin is left out on purpose, so a signed-in person who is not a reader is refused the demo's list entry, its rows, its
signed links and its search, and that refusal can be read back on the cluster.

The demo source is read-only, as every source but a Sjöbod lakehouse is, and marked `annotatable: true`, so its items are
sent to a project, labelled and reviewed: each records the table it was read from and the version the sender saw, and
the work people do on it stays in the annotator's Postgres, as all work in progress does, until the project is
published.

### The demo in the lakehouse

The same four demo datasets (the page corpus, the recordings, the films and the letters: one definition,
`scripts/seed_demo_corpus.py`'s `DATASETS`) are loaded into the dev estate's lakehouse too, so a lakehouse dataset can
be described, sampled, assisted and judged end to end: `lake~workbench-demo$demo$corpus`, `$recordings`, `$films` and
`$letters`, each a namespace of the demo's warehouse `workbench-demo` (§ What the workbench needs from a lakehouse). `demo.lakehouse.enabled` renders a Job
`workbench-demo-load-<digest>` (named as the seed's is, by its whole pod template) that runs
`python -m scripts.load_demo_lakehouse` from the demo image as its own pod: it presents its ServiceAccount's projected
token for the lakehouse's audience (`workbench-demo-load`, `auth.lakehouse.identity`), read from its file at every
call, and writes through the catalog's doors: each namespace,
each table through `CreateTable` (its rows as one Arrow IPC body, written and committed by the catalog in that one
request), and each dataset's full-text index on its row table's `text` (built with pylance on the table
opened through the namespace and committed at `version/create`; the catalog's own index doors answer 406). No table carries a descriptor stamp or a `lineage.*`/`sjobod.*` key;
each carries the loader's own mark (`workbench.demo_loader` in its schema metadata), by which it tells its tables from
anyone else's. A person who may write a dataset's tables describes it in the app.

Every run converges: a table's state is read from `DescribeTable` with `check_declared` (absent, declared and holding no
version, or holding versions), a namespace or table the lakehouse holds is kept, a missing one is created, a table the
loader wrote from an earlier version of its definition (which its mark names) has its rows brought to this one's in
place, over a value someone changed in them since (the table's version before still holds it), a dataset's tables
together or, while one of them is not as the loader wrote it, none, a full-text index that is missing or keeps no word
positions (which finding a phrase needs) is built, and a second run writes nothing. A table declared and holding no
version (a create stopped between its declare and its write, which Sjöbod's own create door can leave, as a stock writer
can) is filled: `CreateTable` writes its first version into the declaration, as Sjöbod's create door does for any declared
table. It holds no data, so nothing is overwritten, and every demo table lives in the namespace the loader creates. A
table that holds versions and that the loader did not create, or that has since changed (its column names and types, or
its row count), is never overwritten, dropped, appended to or indexed; a table whose handling raises is named with what
it raised. Either way the run writes everything else, names that table, and fails, so the Job shows the lakehouse did
not converge, and `make dev-release` (which waits for the Job) fails with it; dropping the table at the catalog's drop
door and running the Job again (any change to its pod template, or deleting the completed Job before the next `make
dev-release`) loads it again. The Job runs one pod at a time, a retry only once the failed pod has ended
(`podReplacementPolicy: Failed`), and two runs at once (an upgrade's Job beside an old one still ending) still write
each table once: the catalog refuses a create of a table that exists, and the refused run reads back the other's.

The loader's warehouse and its `writer` there are the lakehouse's to hold, asked in `deploy/lakehouse-tenant.yaml` and
made once the estate's administrator has applied it (§ What the workbench needs from a lakehouse); the Job runs as soon
as the release is applied, whether or not they stand yet. Until they do the
catalog refuses the loader's first create 404 (no warehouse) or 403 (no grant), and the loader asks again every 2 s,
logging `waiting for the warehouse 'workbench-demo' and this pod's writer grant on it: <the refusal>`, for up to
`demo.lakehouse.waitSeconds` (300 s, below the Job's `activeDeadlineSeconds`, which the render enforces); past that it
fails saying the warehouse or its grant was not in place within that time. The loader's principal is
`kubernetes~system:serviceaccount:workbench:workbench-demo-load` by Sjöbod's rule for a pod's token (its
`catalog/api/security.py`); the catalog's `GET /management/v1/me` with a token of that account reads it back.

### Whose grants are whose

The workbench's services read datasets as the person: under Dex, the person's own token is passed on (it names the
lakehouse's audience), so what a person may read is their own grants, made by their project's administrator at Sjöbod's
doors. The workbench asks nothing for people (the development estate's readers of the demo are a fixture,
§ What the workbench needs from a lakehouse): the grants it asks are for its own pods, each by its ServiceAccount,
only what each uses as itself: the viewer reading the one cell a
signed media link names, the demo loader writing the demo, and the annotator writing a publish into the warehouse the
workbench publishes to (`writer` on `warehouse:annotations`, the chart's `publish.warehouse`; ADR 0038), each organisation's into
its own namespace, `annotations$<organisation>`, whose readers
its administrator grants at the catalog's access door (`docs/PUBLISHED-LABELS.md` § Who reads it). It writes nothing
in the lakehouse while people label. A publish names the tables its items were read from as its run's inputs, which the
lakehouse takes only from a writer that may read them, so the annotator's ServiceAccount reads every warehouse a
project's items come from (`reader` on each, beside its `writer` on the publish warehouse); a publish naming one it may
not read is refused before it writes, saying which. The `annotations` warehouse stands in the workbench's project in the lakehouse; what a published table holds and how a pipeline reads it is `docs/PUBLISHED-LABELS.md`.

## On a platform

A platform runs its own identity provider, OpenFGA and secret store, and the chart names them:

- **Sign-in:** `auth.oidc.issuer`, `idpId` (the lakehouse's idp id for the same issuer, so a grant in either names the
  same person), `audience`, `publicOrigin`, and `dpopRequired` (on where the provider binds tokens). Register a public
  client for the app (`app.oidc.clientId`, PKCE, redirect `<publicOrigin>/auth/callback`) and, where people's reads are
  exchanged (`auth.lakehouse.delegation: exchange`), the exchange client (`auth.oidc.client.id`) whose secret is a
  Secret the platform provides (`auth.oidc.client.secret.name`; § Credentials).
- **What the lakehouse needs of the platform**, where the workbench reads one (Sjöbod's `docs/OPERATORS.md` § 1 and § 9, at
  the commit `docs/sjobod/PROVENANCE.md` names): its catalog keeps its governance records in a PostgreSQL database of its
  own, `catalog` by default, which the platform's DBA creates once with its roles; every session to it is a credential
  the platform's secret store (Vault or OpenBao) issues through its database secrets engine, which the store's operator
  enables and points at that database; and the External Secrets Operator's `VaultDynamicSecret` generators bring each
  credential to the catalog's pods. The workbench takes part in none of it, but depends on it: while that database does
  not answer, every door on a tenant's warehouse answers 503 (code 17, with `Retry-After`), reads included, so the
  workbench's reads of the lakehouse answer 503 and a publish fails after its attempts, to be published again once the
  lakehouse is back. A 503 does not prove a write did not land: Sjöbod closes its own records to a request it answered
  503, but a Lance commit the door began after it is not covered (Sjöbod ADR 0203, amendment of 2026-11-28). An answer
  pylance reports as code 18 (the catalog's 500, which Sjöbod gives a commit it cannot prove rolled back, a gateway's 502
  or 504, a connection reset after the request was sent) and a create the annotator stopped waiting for (30 s) leave
  the outcome unknown. So a publish's create is never sent a second time before the annotator reads the table back at
  its id: a table that stands gives the publish its version; one that does not is sent again after a 503, and after an
  unknown outcome, or a read-back that fails, the publish fails saying so, and publishing again converges on the same
  table.
- **The workbench's own grants in the lakehouse:** each pod's ServiceAccount is its principal there
  (`kubernetes~system:serviceaccount:<namespace>:<release>-<component>`). The viewer's reads the one cell a signed media
  link names, so it needs `reader` on each warehouse whose datasets the viewer signs links for; without it every picture
  and recording fails to load. The annotator's needs `writer` on the publish warehouse and `reader` on each warehouse a
  project's items come from. The chart declares none of it: the lakehouse's administrator does, from the list in
  § What the workbench needs from a lakehouse, as tenant claims in the estate's own GitOps repository where the
  platform runs the Sjöbod operator, or at the catalog's doors, with the publish warehouse and its project, whose admin
  the platform names: its own administrator, who administers what the pods create there and grants its readers.
- **Staying signed in across a reload:** `app.oidc.silentSignIn` (on by default) makes the app's first sign-in in a
  tab ask with `prompt=none`, so an issuer holding the person's login session signs them in again with no form. The
  provider must keep a login session of its own and answer `prompt=none` from it (OIDC Core § 3.1.2.1), returning
  `login_required` or `interaction_required` to the callback when it cannot; for sign-out to end that session, it must
  advertise an `end_session_endpoint` (OpenID Connect RP-Initiated Logout 1.0) and accept the app's root,
  `<publicOrigin>/`, as a registered post-logout redirect (Keycloak: the client's "Valid post logout redirect URIs").
  **Turn it off for an issuer that keeps no session of its own** (Dex without `DEX_SESSIONS_ENABLED`): off, no sign-in
  sends `prompt=none`, and every reload shows the issuer's form once. Off is otherwise the same as on: sign-out is
  remembered in the browser and sends `prompt=login` from then on, and a page restored from the back/forward cache
  while its sign-in was in flight loads again and starts that sign-in over. What a person sees on a reload:

  | Issuer | `silentSignIn: true` | `silentSignIn: false` |
  | --- | --- | --- |
  | Keycloak (a session, `prompt=none` honoured) | no form while its session lasts; its form once after | the same: it answers an ordinary request from its session too, but may show a page of its own (consent, an account chooser) where `prompt=none` guarantees none |
  | Dex with `DEX_SESSIONS_ENABLED` | no form while its session lasts; its form once after | the same, as for Keycloak |
  | Dex without it, `skipApprovalScreen: true` | its form once | its form once |
  | Dex without it, `skipApprovalScreen: false` (Dex's default) | its form, then its form again and its approval screen | its form once, then its approval screen |

  In every case the person comes back to the address they reloaded. A browser that withholds the issuer's cookie is an
  issuer with no session. An issuer that answers `prompt=none` with an error page of its own is left by Back, and the
  app, reloaded or restored from the back/forward cache, then asks the person, once. Sign-out records in this browser the id
  of the last sign-out (never removed), and a completed sign-in the id it answered; until they match no sign-in is
  silent and each sends `prompt=login`, another tab still signed in drops its tokens and shows the one prompt to sign in
  again over the page as it was (nothing leaves until the person chooses, and the canvas keeps its unsaved edits), and a
  sign-in sent before the last sign-out is discarded at its callback. Neither value is a credential.
- **The sources:** `sources` lists what the release reads, rendered into the file every service reads
  (`<release>-sources`) and checked at render: a DNS-label `name` each, at most one `kind: sjobod`, and no property that
  names a credential. A lakehouse is `kind: sjobod` with its catalog's `uri`; `auth.lakehouse.audience` names its audience
  and `auth.lakehouse.delegation` how a person's read reaches it (`exchange` at a provider that exchanges its own tokens,
  `forward` where it does not), and further issuers each name their own (`auth.oidc.providers[].lakehouse`). Only the
  lakehouse is sent a token and published to.
- **Authorization:** `auth.fga.apiUrl` and `auth.fga.store`; the store admits each client by its pod's projected token
  for `auth.fga.identity.audience` (§ Credentials).
- **A person's query** (the Query panel: SQL over a dataset's tables, Cypher over the graph its description states; ADR
  0049 and 0050) runs in a process of its own inside the viewer's pod, at most 336 MiB and 17 s, and takes one of
  `media.viewer.derivedBuilds`' slots: with one, a query, a derived view and the knowledge graph's cold build wait on each
  other, the later refused with Retry-After. A second slot needs 352 MiB more of the viewer's memory limit
  (`chart/values.yaml` holds the sum). It reads a lakehouse's tables on the credentials the catalog vended to its asker. A
  source on an object store that the viewer reads on its pod's own identity, whose tables' opens carry no credential, is
  open to no query, neither its tables in SQL nor its graph in Cypher, and the panel says so: nothing of the pod's
  identity is handed to a statement.
- **Media parsing:** `derive` (ADR 0043) decodes a document's waveform for the viewer and holds no grant. It verifies
  the viewer's projected token (audience `derive.audience`) against the cluster's ServiceAccount issuer:
  `derive.callerIssuer.issuer` is the `iss` the cluster's tokens carry, required with sign-in on. A managed cluster's
  public OIDC issuer serves its key set to anyone, so `keysUrl` stays empty and `peers` names that issuer's address as
  an `ipBlock` with `ports: [443]`; a cluster whose issuer answers only a bearer (k3s) is read through an issuer
  mirror, as `deploy/values-dev.yaml` does with the development OpenFGA's. `derive.dns.to` names the cluster DNS's
  pods (CoreDNS in `kube-system` by default). `derive`'s NetworkPolicy renders whatever `networkPolicy.enabled` says.
  `derive.decodes` x `derive.decodeMemoryBytes` plus 160 MiB must fit its memory limit.
  A NetworkPolicy names peers by address, not by name: an issuer whose key set is served from a CDN or another address
  that changes cannot be named by a fixed `ipBlock`, and a wide one (`0.0.0.0/0` on 443) would let a parser reach any
  HTTPS host. On such a platform, mirror the key set inside the cluster (as development does) and name the mirror's
  pods, or use a CNI with name-based egress (Cilium's `toFQDNs`, which a plain NetworkPolicy cannot express).
- **Models:** the workbench deploys none (ADR 0023). `models.endpoint.url` names the model endpoint assist asks: a Ray Serve deployment that speaks the workbench's model protocol, at its route prefix behind Serve's HTTP proxy (`http://<rayservice>-serve-svc:8000/<route prefix>`; ADR 0032, `docs/model-protocol.md` § A Ray Serve deployment); `models.endpoint.audience` is the audience of the ServiceAccount token the annotator presents to it (projected, an hour, read on every call), which the deployment verifies itself against the cluster issuer, with its subject the annotator's ServiceAccount (`system:serviceaccount:<namespace>:<release>-annotator`), since Serve verifies no token; `models.endpoint.timeoutSeconds` is how long an ask may take. With no `url` the release has no assist and the canvas says so. Each model's weights carry their own licence, checked before use.
- **The secret store:** `secretStore.address` names the platform's OpenBao (or Vault), with `secretStore.ca` a ConfigMap
  holding the CA its certificate is verified against; `secretStore.roles`, `.database`, `.logins`, `.transit` and
  `.mediaLinkKey` name the objects the store's operator creates for the workbench (§ Credentials). Git holds no
  secret's value, and the release mounts none.
- **The annotator's state:** `state.host` (and `port`, `database`) names a database of the platform's PostgreSQL,
  `state.migratorRole` the base role that owns it and its schema, `state.role` the base role every request acts as, both
  logging in as nobody, and `state.ca` the Secret holding the certificate
  authority the server's certificate is verified against (key `ca.crt` unless the values name another). Each new
  connection logs in on a login the secret store issues the annotator (§ Credentials), always `verify-full`, with no way
  to turn it down: the server's certificate carries `state.host` as a name, and the server takes TLS connections with
  password authentication. The database and the base roles exist before the install, as the platform's DBA makes them
  (the development fixture's `files/provision.sql` is the form): `state.migratorRole` owns the database (so the schema
  `public`, which PostgreSQL 15 and later give the database's owner, is its alone to create in) and is granted
  `state.role` `WITH INHERIT TRUE, SET FALSE` (so the migration can take over what an earlier image's request role made),
  `state.role` owns nothing and holds `CONNECT` alone (`TEMPORARY` on the database is revoked from `PUBLIC` and granted
  the migrator alone, since a temporary table is an object its creator owns), and the store's issuer holds `ADMIN` on both. **The schema is
  applied once a release** by the migration Job (`<release>-annotator-migrate`, `python -m annotator.state.migrate`, a
  `pre-install,pre-upgrade` hook, so Helm runs it before it touches the Deployment and fails the release, leaving the
  pods as they were, when it fails; Argo CD runs the same hook as PreSync): on a login of the store's database role
  `secretStore.logins.migrator` as its own ServiceAccount (`secretStore.roles.migrate`), in one transaction behind an
  advisory lock, it moves to the migrator whatever `state.role` owns, applies `schema.sql` when the database's revision
  (`schema_revision`) is none or behind the image's, refuses one ahead of it or at its revision from another script (a
  change to the script made without moving the revision: the suite pins each revision's digest, so such a change fails
  it first), naming both, and changes nothing then; it grants `state.role` reads and writes of the rows and
  nothing more, and refuses to commit while `state.role` could still own or create an object (a database the request
  role still owns fails it, naming what to change). Its changes wait at most `state.migrate.lockTimeoutSeconds` (10) for a
  request's lock and the run at most `state.migrate.deadlineSeconds` (600); a failed run changes nothing and runs again.
  A revision may refuse what the pods of the release before it write: from revision 7 the database refuses any project
  or task whose ontology names a `modality`, and the release before writes one into every project and task it changes.
  So between the Job's commit and the roll the old pods refuse a send, a claim, a submit, a review and a change of a
  project (reads are served); a refused write writes nothing, and is made again once the new pods serve. From revision 10
  it refuses any project or task whose document carries classes (ADR 0055), so until the roll the old pods refuse every
  save too, and read an item or a project as one with no classes. Revision 11 gives exports rows of their own: it moves each
  project's past exports there, and fails one that was being written, saying the workbench was updated meanwhile, so it is
  exported again. Until the roll the old pods show no exports and can start none, and a publish they start is refused. A
  publish left unfinished goes on by itself when nothing of it was sent yet, or when its table was whole; one with a part
  written fails saying so, names that table, and is published anew. Release when few people label and nothing is being
  published or exported. The Job ends its store token when it ends, which drops its login. A pod applies nothing: it reads
  the revision at start and
  refuses to start at any other than its image's, naming both. There are no down migrations: an image with revisions
  meets a schema ahead of it and its pods refuse it; an image from before revisions (the only older one) applies its
  schema at start as `state.role`, which owns nothing and may create nothing, so its pods fail at start on `must be
  owner` or `permission denied for schema public`. Roll forward. The suite and the development estate run PostgreSQL 17. Who reaches
  the server is the platform's policy. `state.statementTimeoutSeconds` (30) and `state.lockTimeoutSeconds` (10) bound
  how long one statement may run, and wait for another request's lock, before the database cancels it and the request
  answers 503 with the reason.
- **Live updates (ADR 0040):** each annotator replica holds one more connection to its database than its pool, a
  listening session (`LISTEN annotator_live`) that must be a session connection: behind a pooler in transaction mode it
  hears nothing, the replica refuses live streams (503) and the app reads on the reader's return to the window
  instead. A browser's stream (`GET /api/annotator/projects/<id>/live`, server-sent events) stays open up to
  `live.streamSeconds` (300) and is quiet for at most `live.heartbeatSeconds` (15), so the Gateway's idle timeout for
  it must be longer than that, and it must not buffer the response. `live.streams` (500) and `live.streamsPerPerson`
  (8) bound what one replica holds; `live.backlog` (256) and `live.sendSeconds` (10) drop a browser that stopped reading.
  A replica holds two listening sessions for about a second each time it replaces one (the next listens before the
  last closes), and a tab holds two streams for up to ten seconds each time one is renewed.
- **Availability (WB-169):** every service (the annotator, the viewer, search, the app and derive) runs `replicas` (2)
  pods, a PodDisruptionBudget lets a drain or an upgrade take one at a time (`availability.maxUnavailable`, a pod that is
  not ready always evictable), and its pods are spread across nodes (`availability.spread`, `ScheduleAnyway`, so one
  node still holds both). Each service's `autoscaling.enabled` renders a HorizontalPodAutoscaler on CPU from `replicas`
  to `maxReplicas` (the metrics API, metrics-server, is the cluster's), and the Deployment then names no count, so an
  upgrade never resets what the autoscaler chose. **Turning autoscaling on drops to one pod for a moment:** the upgrade
  that removes the count from the Deployment (Helm's three-way merge deletes a field the release no longer renders)
  leaves the API server to default it to 1, and one of the two pods is removed at once (a scale-down, which no
  disruption budget holds), until the new autoscaler raises the count to `replicas` again at its next sync (15 s by
  default). The pod that stays serves throughout; turn it on outside the busy hours, or accept a request or two answered
  more slowly. Turning it off renders the count again and raises the Deployment to it at once. (A chart cannot keep the
  count for that one upgrade alone: it renders the same under Helm and under a GitOps reconciler, neither of which tells
  it what the cluster holds.) What each replica keeps of its own is `docs/design/data-path.md` §9. Each HTTPRoute rule carries a request timeout
  (`timeouts.request`, Gateway API's extended `HTTPRouteRequestTimeout`): the annotator `route.timeoutSeconds` (330,
  refused at or under `live.streamSeconds`, which would cut every live stream, or `models.endpoint.timeoutSeconds`, which
  would cut an assist ask), the viewer `media.viewer.routeTimeoutSeconds` (180: a waveform is waited for 160 s) with none
  on its byte-streaming door's reads (`media.viewer.streamDoors`, `GET` only, which a media element holds open while it
  plays), search `media.search.routeTimeoutSeconds` (130, refused at or under `media.search.modelsDeadlineSeconds`, 100:
  one search's embedding and rerank together, each given what is left, and a search past it answers 503) and the app
  `app.routeTimeoutSeconds` (30). A Gateway that does not implement the feature ignores the field: Traefik's Gateway provider (k3s's, the
  development estate's, v3.7.8) advertises no `HTTPRouteRequestTimeout` in its GatewayClass's `supportedFeatures` and
  reads no `timeouts` (read 2026-12-09), so there the timeouts are declared and not enforced.
- **A source that stops answering the datasets list:** the viewer answers `GET /api/datasets` within 5 s with every
  source that answered, and walks each source for a person on a thread of its own. pylance's REST client offers no
  request timeout (pylance 15.0.0, measured 2026-12-20: a call to a socket that accepts and never answers was still
  waiting after 400 s), so a walk still waiting 10 s past its deadline gives its slot back and its thread is counted
  abandoned, logged as `source <name>: a walk of it is still waiting on its catalog 10 s past its deadline and is
  abandoned; <n> abandoned now`. At 8 abandoned walks the viewer logs `source <name>: 8 abandoned walks still wait on its
  catalog; it is asked nothing until one of them ends`, and every list names that source as not answering, the others
  listed as usual. It is asked again as soon as one of those calls ends. A catalog that swallowed the connections
  never ends them: then restart the viewer's pods.
- **Search's model servers:** `media.models.embedUrl` and `rerankUrl`, the vLLM servers search's semantic and reranked
  queries ask (`/v1/embeddings`, `/v1/rerank`) and the viewer's health report reaches, are required while search is
  enabled. One search waits on them at most `media.search.modelsDeadlineSeconds` in all. The workbench deploys no model; a
  platform supplies them in production. Search was run against vLLM 0.35.0 (2026-12-22), started with:

  ```bash
  vllm serve Qwen/Qwen3-VL-Embedding-2B --runner pooling --max-model-len 8192 \
    --limit-mm-per-prompt '{"image": 1, "video": 0}'
  vllm serve Qwen/Qwen3-VL-Reranker-2B --runner pooling --max-model-len 4096 \
    --limit-mm-per-prompt '{"image": 0, "video": 0}' \
    --hf-overrides '{"architectures": ["Qwen3VLForSequenceClassification"], "classifier_from_token": ["no", "yes"], "is_original_qwen3_reranker": true}' \
    --chat-template qwen3_vl_reranker.jinja
  ```

  - **The reranker needs its chat template**, vLLM's own `examples/pooling/score/template/qwen3_vl_reranker.jinja`: search
    sends the query and the documents as they are, and the server writes the model's prompt around them. Started without it,
    the server answers with wrong scores and no error (the right document first for one of eight test queries, against four
    with it).
  - **The reranker's context must be at least 4,096 tokens.** Search has it read at most 1,024 tokens of the query and 2,048
    of each document; what is longer is cut.
  - **On an NVIDIA GB10**, vLLM 0.35.0's default attention kernels do not load (`the provided PTX was compiled with an
    unsupported toolchain`): add `--attention-backend TRITON_ATTN` to both servers, and `--mm-encoder-attn-backend
    TORCH_SDPA` to the embedding server.
  - **A picture a person searches with is cut to its centred square**, 392 pixels a side, before it is embedded. A dataset's
    image vectors must be made from the same cut.

  The development overlay names the model stand-in (`deploy/fixtures/model-stand-in`) for both, and it is **exact text only,
  not meaning search**: its `/v1/embeddings` answers a text's hash (`workbench.stand_in_vectors`, model `demo-hash-vectors`,
  8 dimensions), the one the demo seeder writes the page corpus's query vectors with (`text_embedding`, declared as its
  `semantic` search), so a semantic search finds a page whose text it repeats and relates nothing else; its `/v1/rerank`
  scores the share of the query's words each hit holds; its `/health` answers.
- **DPoP proofs, once across every replica:** each service that checks DPoP proofs (the annotator, the viewer, search)
  records each proof's first use in the annotator's database (table `dpop_proofs`), as a base role of its own,
  `state.proofRecorders.<service>` (the development fixture's `proofs_annotator`, `proofs_viewer`, `proofs_search`), on
  a login the secret store issues it (`secretStore.logins.proofRecorders.<service>`, `CONNECTION LIMIT 8`: a pod's pool
  holds four), verified against `state.ca`. The migration Job grants each `INSERT`, `DELETE` and `SELECT (expires_at)`
  on that table alone (the sweep of expired proofs reads the expiry) and takes every other role's hold on it, the
  annotator's request role's included. The platform makes the roles with the database; all three are required whenever
  `auth.enabled`, and a service with sign-in on and no proofs' database named refuses to start. A proof whose first
  use the database cannot record is refused 503.
- **Who may describe a dataset:** a person sets a dataset's descriptor at the annotator's `PUT /descriptors/<dataset>`
  unless the deployment's descriptor file describes it (409). A person's description stands over the stamp its pipeline
  left on the tables (ADR 0048), for every reader, until it is cleared, which brings the stamp back; the stamp itself is
  never touched, and nothing is written to the source. Who may override a stamp is who may describe. On a lakehouse read as the
  person, they must hold `can_write_data` on every table the descriptor names (and every table the one it replaces
  names), as the lakehouse answers them at its `my-permissions` door. On any source the workbench decides for (a
  lance-namespace catalog, a bare table, a lakehouse read as the workbench), whose data it only reads, an administrator
  of an organisation the source's `readers.orgs` names may (owner, 2026-11-30): where two organisations read one source,
  an admin of either sets the description both read. On a lakehouse's directory stand-in, which runs only with sign-in
  off, the one local person may. Whoever set a description may always clear it (`DELETE /descriptors/<dataset>`), while they may read the dataset at all, even once they may write none of its tables and others read the dataset by it (owner, 2026-11-30). A
  description whose items' table, documents' table, item key, document key or media column is gone, renamed or of a type
  no view reads applies to nobody, and the dataset says why. Anything else it names that is so (a table, a column) costs
  its own role alone, and the dataset says which and why, but never names a table a reader's lakehouse gives them no
  word of; who may change the description is then still who may write every table it names. Describing the dataset again keeps
  what the person leaves untouched as it was named, a lost part too, which applies again by itself once the tables hold it. Where the workbench itself can establish that
  a table is gone (a source it reads as itself or as nobody: its own listing, read to its end, lacks the table), whoever may write the
  tables it names that remain may clear it or describe the dataset again. On a lakehouse read as the person it cannot:
  the lakehouse answers a table the asker may not see exactly as one that is not there, to the workbench's own
  identity as to anyone, so there only the description's setter can clear it. Of a table Lance cannot read (§ Without
  Sjöbod, or beside it) the same holds until that table is mended.
- **A description nobody can clear** (its setter gone, a named table dropped from a lakehouse read as the person): put a
  descriptor file for the dataset in `WORKBENCH_DESCRIPTOR_DIR` (`<dataset id>.json`, in git with the deployment). The
  file overrides a person's description whatever its state, for every reader, and no person can set one beside it.
- **The descriptor reader:** the descriptors people set are kept in the annotator's database (table `descriptors`), and
  the viewer and search read them as a base role of their own, `state.descriptorReader.role` (the development fixture's
  `descriptor_reader`), each on a login the secret store issues as its member, verified against `state.ca` like the
  annotator. The platform's DBA makes that role once: `NOLOGIN`, no password, `CONNECT` on the annotator's database,
  nothing more; each issued login carries its own `CONNECTION LIMIT` (4: a pod holds at most two connections). Its one grant, `SELECT ON descriptors`, is the
  migration Job's to give, as the table's owner, on every run; a role named and not made yet fails the Job, naming it,
  and so the release. Left empty, no reader is configured, and the viewer and search show a dataset only a person
  described as a plain table. The viewer and search show
  a save or a clear to the person who made it at once (the app names its revision on its next reads) and to every
  other reader within 30 s; while the database cannot be reached they serve what they held, and a dataset whose
  record cannot be checked reads by its pipeline's stamp, or as a plain table where it has none, and is never refused;
  the Schema panel says that a person's description could not be checked. The annotator answers 503 then instead, so
  labelling never reads a described dataset as one with no descriptor.
- **What the platform keeps for the annotator** (ADR 0036): its PostgreSQL holds people's unpublished work (every
  project's tasks, drafts, claims, verdicts and the last saves each item can be undone to) until a project is
  published, and nothing else holds it. So the platform backs that database up, and its backup schedule is how much
  recent labelling a restore can lose: a restore from a backup taken an hour before a failure brings the work back as
  it was an hour before. What a publish wrote to the lakehouse is the lakehouse's and is not lost with it. Bringing a
  restored database back: point `state` at it (the same roles, the migrator owning it) and run the release again
  (`helm upgrade`, or the GitOps sync), whose migration Job brings a database restored from an earlier release to the
  image's revision before the pods roll. One case needs a person: a project
  published after the backup was taken reads as unpublished in the restored database, while the lakehouse already holds
  what it published; publishing it again would write a second table, so check the lakehouse for that project's table
  before publishing anything a restore brought back. A restore taken during a publish keeps that publish's token, and
  the publish completes as it would have. The development fixture has one instance and no backup.
- **Routes:** `route.parentRefs` and `route.hostnames`; `networkPolicy.enabled` for the release's own policies.

### Logs

A failure is written in two places, matched by the trace id both carry (what is written outside a request, as at a
start or by a poll, has none: by its time, its logger and its message):

- **The pod's own log** (`kubectl logs`, or whatever collects the cluster's logs) holds the whole record: the error's
  words, its traceback and every value the code named. Those can quote what a person typed, a document's key or where a
  table lies, so reading pods' logs is the more trusted right, given to those who run the service.
- **What `otel.enabled` exports** holds that it happened and where: the message as the code has it, with its values left
  out, the error's class (`exception.type`), its frames (`exception.stacktrace`, the code's lines and never the error's
  words), the route, the status and the trace. A library's own finished message is left out whole. Nothing else is
  exported (`workbench.otel`), so the monitoring system may be open to more people.

The audit trail is apart from both: it names people on purpose, on the scope `workbench.audit`. Where it is kept, for how
long and who may read it are the platform's: its gateway may route that scope to a store of its own, and one that does not
keeps it among the services' other logs, for as long as those are kept and open to whoever reads them. The development
estate's does not, and keeps its logs 14 days. A platform that collects its pods' logs into the same monitoring system
brings the errors' words there itself, and decides there who reads them.

### Alerts and the dashboard

With `otel.enabled`, two ConfigMaps are the platform's to ask for, and neither is rendered unasked:

- `monitoring.alerts.enabled`: `<release>-alert-rules`, key `workbench-rules.yml`, a Prometheus rule file
  (`chart/files/alerts/rules.yml`) for Prometheus, vmalert or another evaluator of that format.
- `monitoring.dashboard.enabled`: `<release>-dashboard`, a Perses dashboard, key `workbench.json`
  (`chart/files/dashboards/workbench.json`), and the project it belongs to, key `project.json`: Perses provisions a
  dashboard only where its project is.

Rendering a ConfigMap loads nothing: the platform has its evaluator and its dashboard server read it. An evaluator and a
Perses that read files mount it, in the workbench's own namespace, or are handed the files at their own install. The
development estate's do that: its vmalert reads one rules file (`-rule=/etc/alerting/rules.yml`) and its Perses the
folders it is told (`provisioning.folders`), each from a ConfigMap of the estate's own release, so neither finds these and
the estate's operator adds the two files there. Where a sidecar or an operator finds ConfigMaps by a label, name it in
`monitoring.alerts.labels` and `monitoring.dashboard.labels`. Whom an alert tells is the platform's. The rules read the
names a Prometheus-compatible store gives metrics sent over OTLP (`http.server.request.duration` in seconds becomes
`http_server_request_duration_seconds_bucket`), with `service.name` as the label `service_name`.

| Alert | What to do |
| --- | --- |
| `WorkbenchServerErrors` | more than 2% of a service's answers, and at least 5 in 10 minutes, are 500, 502 or 504: its log names each, by the trace id the answer carries in `instance` |
| `WorkbenchSlow` | a service's p95 is above 5 s, its live streams and the media it streams left out: open a slow trace, whose spans are the database, the tables read and the services asked |
| `WorkbenchRefusesForLoad` | people are refused by a bound of the pod's, below: add replicas, or raise the bound with the memory it needs |
| `WorkbenchDatabasePoolExhausted` | requests get no database connection: look for a statement or a lock that holds them, then whether the database answers and the secret store issues logins |
| `WorkbenchCannotReach` | the sign-in provider, OpenFGA, the secret store, the annotator's database or a model server does not answer, at least twice in 10 minutes; the alert's `poll` says which. OpenFGA is asked by people's requests and a model server only when a browser asks the viewer's `/api/health`, so neither is told of while nobody uses the workbench |
| `WorkbenchPublishFailed`, `WorkbenchExportFailed` | a run ended for no reason its people can mend: the annotator's log has the project and the cause; it is run again from the project's Publish screen |

The bound a refusal met (`workbench_refusals_total`, by `bound`):

| `bound` | What it holds | Its setting |
| --- | --- | --- |
| `derived_builds` | views built, graphs and people's queries at once in a viewer | `media.viewer.derivedBuilds` |
| `sort_or_filter`, `derive_reads` | sorts, filters and checks of a table at once in a viewer; answers of `derive` read at once | none: more viewer replicas |
| `searches` | text searches and lists of similar rows at once in a pod (16), those given up on storage that has not answered yet among them | none: whether the storage answers, then more replicas |
| `picture_searches` | pictures searched by at once in a search pod | none: more search replicas |
| `search_rate` | searches of one person | none; not alerted on |
| `live_streams`, `live_streams_per_person` | live updates one annotator holds, in all and for one person (not alerted on) | `live.streams`, `live.streamsPerPerson` |
| `database_pool` | the connections of a pod's pool (the annotator's 10) | none in the chart: what holds them, then more replicas |
| `database_statement` | how long a statement may run, or wait for a lock | `state.statementTimeoutSeconds`, `state.lockTimeoutSeconds` |

### Credentials

Every credential a workbench pod holds is a file, read when it is used, or a credential the platform's secret store
issued it in memory; never an environment value, and none long-lived. `make chart-check` renders the development overlay
and a platform's values and lists every Secret volume and projected token each workload mounts, and every credential the
store issues a pod, with how each is renewed (`scripts/mounted_credentials.py`), and fails on a Secret it names no
renewal for or one taken through the environment. Per credential, what a platform must provide, and what the workbench
does where it cannot:

| Credential | Who presents it, to whom | What the platform provides | Where it cannot |
| --- | --- | --- | --- |
| A pod's own identity at the lakehouse | the viewer (a signed link's cell), the annotator (a publish), any service reading a lakehouse source as the workbench, the demo loader; to the lakehouse's catalog | a lakehouse that verifies the cluster's ServiceAccount tokens for one audience (`auth.lakehouse.identity.audience`, Sjöbod's `SJOBOD_SA_AUDIENCE`, `sjobod-catalog`) against the cluster's issuer and admits a token minted for the chart's `expirationSeconds` (600; Sjöbod admits up to `SJOBOD_SA_MAX_TOKEN_SECONDS`, 3600), and grants to those accounts | nothing to fall back to: a lakehouse that trusts no cluster token refuses every read and write made as the workbench, while people's own reads go on |
| A pod's own identity at the workbench's OpenFGA | the annotator, the viewer and search beside a source the workbench decides, the model writer Job; to OpenFGA | an OpenFGA with `authn.method: oidc` for `auth.fga.identity.audience` (`workbench-openfga`), the cluster's issuer (`authn.oidc.issuer`, or an issuer mirror and the issuer as an alias where the issuer serves discovery only to a bearer, as k3s does: `deploy/fixtures/openfga`), and its `subjects` the release's accounts (`system:serviceaccount:<namespace>:<release>-annotator`, `-viewer`, `-search`, `-model-writer`). OpenFGA reads its config only at start, so a changed allow-list needs a restart of OpenFGA, never of the workbench | an OpenFGA that offers only a preshared key takes no pod token, and the chart mounts no preshared key: with `auth.fga.identity.audience: ""` the workbench presents nothing, and such a store is left to admit the workbench's pods by the network alone, which no production install should accept |
| A person's token, exchanged | the annotator, the viewer and search, under `auth.lakehouse.delegation: exchange`; to the issuer's token endpoint, as `auth.oidc.client.id` | an issuer that exchanges its own tokens for the lakehouse's audience (RFC 8693; Keycloak), a confidential client registered there, and its secret in a Secret (`auth.oidc.client.secret`). Where the issuer requires a client secret for it (Dex v2.46.1 authenticates a client by `client_secret_basic` or `client_secret_post` only), the secret is the issuer's to rotate: rotate it at the issuer, let the platform's secret operator refresh the Secret, and the next exchange reads the new file, with no restart. An issuer that authenticates a client by a signed assertion (`private_key_jwt`, or a federated one from the pod's identity) could replace the secret; the workbench does not offer that yet | `forward`: where the issuer binds no token and the sign-in asks for the lakehouse's audience (Dex), the person's own token is passed on and no client exists |
| Telemetry, the model endpoint, a store | each service; to the OTLP gateway (`otel.identity`), the model endpoint (`models.endpoint.audience`), an object store (`storeIdentity`) | each a projected ServiceAccount token for its audience, verified against the cluster's issuer | none named: no token is presented, and a gateway or endpoint that asks for one refuses |
| A pod's own identity at the secret store, and the store token it gets | the annotator, its migration Job, the viewer, search (with a descriptor reader or authentication on); to the store's Kubernetes auth method (`secretStore.authMount`) | a store whose Kubernetes auth method verifies the cluster's tokens for `secretStore.audience` (`workbench-secret-store`), a login role per pod (`secretStore.roles`) bound to its one ServiceAccount, its own policies only and no default policy, issuing a token of at most an hour. The pod logs in again at half the token's lease, on the projected token as the kubelet last rotated it, and holds the token in memory | a store that issues only long-lived tokens (no `token_ttl`) is refused at the login: the workbench takes a store token of 60 s to an hour and no other |
| The annotator's, its migration Job's, the descriptor reader's and each service's proof recorder's database logins | the annotator, its migration Job (as `state.migratorRole`, one login a run, ended with it), the viewer and search; to the state database | the store's database engine (`secretStore.database`) with a connection to the database as an issuer role the platform's DBA created (`CREATEROLE` and `ADMIN` on the base roles, granted `INHERIT FALSE, SET FALSE`; `ADMIN` still lets it grant itself a base role and become it, so its password is in effect the database owner's credential, as wherever a store issues leased logins: it is generated and kept by the store, read by nobody else but the DBA's provisioning once, in no git, Secret or environment, and rotated by the store's operator), and a login role per base role (`secretStore.logins`) whose creation statement makes a role of its own `IN ROLE <base>` `VALID UNTIL '{{expiration}}'` and whose revocation statement drops it, for a lease of about 15 minutes (an hour at most). The base roles are `NOLOGIN` with no password. Each pool takes the login it holds at each new connection, asks the store for a new one once what is left of the held one no longer covers a pooled connection's 10-minute life and a minute more, so no connection outlives its login and no pod restarts; every session acts as the base role (`-c role=`) | a store with no database engine, or a PostgreSQL the platform will not give the store an issuer on, leaves the workbench no login: it has no password path, and the annotator does not start, and the viewer and search show a dataset only a person described as a plain table |
| The development OpenFGA's database password | OpenFGA (the `deploy/fixtures/openfga` release); to its database | not the workbench's to ask: a platform's OpenFGA and its database are the platform's. The fixture's form: OpenFGA v1.23.1 connects as one user fixed at its start (`datastore.uri`), so no login per lease reaches it; it reads that user's password from the file `PGPASSFILE` names at every new connection (its `createBeforeConnect`). The store holds that user as a static role (`deploy/openbao-client.yaml`, `staticRoles.openfga: {username: openfga, rotationPeriod: 1h}`): it sets the password every hour and whenever it writes the role, which its seed does on each start of the (in-memory) store; a read changes nothing, so every replica reads the same one. The PostgreSQL fixture creates the login with no expiry (`VALID UNTIL 'infinity'`, since the store's rotation sets a password and nothing else) and grants it to the issuer `WITH ADMIN`, which the store needs to write the role. The pod's sidecar (`chart/files/pgpass.sh`) reads `static-creds/openfga` one second past the store's next rotation (its `ttl`) and every 30 s (`secretStore.pollSeconds`), and rewrites the file when the password changed; a connection lives at most 10 minutes (`connMaxLifetime`). Measured 2026-12-03: after a change, new connections log in on the new password with no restart, where the URI's `passfile`, read once at start, failed every request | the password changes at once when the store rotates it, so new connections are refused until the sidecar reads it: about a second after a scheduled rotation, up to 30 s after one out of schedule (a store restart, an operator's `rotate-role`); sessions already open go on. The sidecar unable to reach the store leaves the file as it is, and the server's next login after a rotation is refused |
| The media-link signing key | the viewer; to the secret store's transit engine | a transit key (`secretStore.transit`, `.mediaLinkKey`, `ed25519`) the viewer's policy may `sign` with and read the public versions of (`transit/keys/<key>`, which serves no private key), and do nothing else, never exportable. The viewer verifies each fetch against those public versions, read again every 30 s and on a version it has not read (measured: 100 links verified at the store took 70 to 93 ms and 100 store requests on loopback, in the viewer 4 ms; the store unreachable, the versions last read verify for 5 minutes). The store rotates it every 30 days (`autoRotatePeriod: 720h` in `deploy/openbao-client.yaml`); a link names the version that signed it, so an older one verifies until retired, and a retired one is refused within 30 s. A version is retired by the declaration's floor (`minDecryptionVersion`), which the store's seed applies on every pass; none is declared, since a fixed floor in git either retires nothing or, set ahead of the rotations, refuses live links, and a link's own expiry already ends it. The private key never enters a pod | a store with no transit engine signs no link: the signing door answers 503 and media is not shown; there is no key-file fallback |

The PostgreSQL fixture (`deploy/fixtures/postgres`) is the development stand-in for the platform's DBA: its
provisioning Job (`<release>-provision`, every install and upgrade) makes the base roles `NOLOGIN PASSWORD NULL`, gives the
annotator's database to the migrator (a database an earlier provisioning gave the request role converges on the next
run; the migration Job then moves the tables), and the
issuer with the password it reads from the store as its own ServiceAccount (the store's role
`client.workbench.provision`), and the store reaches the server past its NetworkPolicy (`workbench.storeFrom`). The
store verifies the server (`sslmode=verify-full`) against the fixture's CA: `deploy/openbao-client.yaml` names it
(`caFrom`, the Secret `workbench-postgres-ca`, key `ca.crt`, the authority's certificate and no private key), the store's
fixture copies it with the External Secrets Operator as its own ServiceAccount (`sjobod-openbao-client-cas-workbench` in
`default`), and the fixture grants that account `get` on that one Secret (`templates/store-reads-the-ca.yaml`). The
server's certificate names `workbench-postgres.workbench.svc` (`templates/tls.yaml`). Until the copy arrives the store
issues no login for the connection.

#### Rotation drill

Run with a person signed in to the app, a dataset open and a media item playing, and watch that nothing restarts
(`kubectl -n workbench get pods -w` shows no new pod and no restart count rising). The store's commands run as its
operator (on the development estate: `kubectl -n default exec deploy/sjobod-openbao -- env BAO_ADDR=http://127.0.0.1:8200
BAO_TOKEN=<the fixture's root token> bao ...`).

1. **Rotate the media-link key.** Copy a signed link from the open item (the network panel's `/api/viewer/signed-media/…`)
   and note its version (the middle of the token's three dot-separated parts). Then
   `bao write -f clients/workbench/transit/keys/media-links/rotate`. The item keeps playing; a page opened now signs its
   links with the next version; the copied link still answers 200.
2. **Retire the old version.** Set `minDecryptionVersion: <new>` on `media-links` in `deploy/openbao-client.yaml` and
   seed the store (`make k3s-up` in Sjöbod with the file; a floor set by hand is reset by the seed's next pass). Within 30 s (the viewer's read of the key's versions) the copied link answers 403; a reload signs new links and the
   item plays.
3. **Let a database lease end.** `bao lease revoke -prefix clients/workbench/database/creds/annotator` (and
   `…/creds/descriptor-reader`) ends every issued login at once, as their lease's end does: the store drops the roles.
   A pooled connection whose login is gone fails the check it gets before it is handed out (`SELECT session_user`;
   PostgreSQL answers `invalid role OID` there, while an empty query still passes) and is closed, and a connect the
   database refuses drops the held login, so the next connection takes a new one from the store. Save a label and
   reload a dataset page: both answer with no restart, and `psql` as the superuser shows new `v-…` roles, members of
   `annotator` and `descriptor_reader`, with `VALID UNTIL` about 15 minutes out, and none of the revoked ones.
4. **Rotate the development OpenFGA's login.** `bao write -f clients/workbench/database/rotate-role/openfga` sets a new
   password at once, as the hourly rotation and a restart of the store do. Within 30 s the OpenFGA pod's `pgpass`
   container logs `wrote the database password of openfga`, and opening a project (an authorization check) keeps
   answering; the OpenFGA pod does not restart.
5. **Telemetry.** The services' traces and logs keep arriving at the OTLP gateway throughout (their export presents the
   projected token, which no step above touches).
6. **The store itself.** A restart of the development store regenerates its transit keys, so every link signed before
   it is refused (a reload signs new ones), and the store's own tokens are forgotten: each pod's next call is refused
   403, and the pod logs in once more and asks again, with no restart. Its seed writes OpenFGA's static role again,
   which sets a new password; the sidecar reads it within 30 s, as in step 4.

## Without Sjöbod, or beside it

The workbench reads any Lance data a release declares, read-only, beside a lakehouse or with none:

- `kind: namespace`: a lance-namespace catalog by `impl` (`dir` or `rest`) and its `properties`; with `claim`, a
  PersistentVolumeClaim mounted read-only as a `dir` catalog's `root` (the directory `path` names on it, when it names
  one). A `rest` catalog names the store prefixes its
  tables may lie under (`locations`): a table it places anywhere else is refused, and its tables are read on the
  `storage` options the release declares, never on what the catalog answers.
- `kind: tables`: a bare Lance table (a URI ending `.lance`) or a directory of them, by `uri`, or by `path` on a
  `claim`.

```yaml
sources:
  - { name: archive, title: Field archive, kind: namespace, impl: dir, claim: archive-catalog, readers: { orgs: [acme] } }
  - name: scans
    kind: tables
    uri: s3://scans/2026.lance
    storage:
      region: eu-north-1
      aws_role_arn: arn:aws:iam::123456789012:role/workbench-scans
      aws_web_identity_token_file: /var/run/secrets/workbench/store/token
    readers: { people: [corp~ada] }
storeIdentity: { audience: sts.amazonaws.com }
```

**Who decides a read.** A lakehouse read as the person (`identity: person`) decides every read itself, on the person's
token. Every other source (a `namespace` or `tables` source, and a lakehouse read as the workbench, `identity: service`)
knows nobody, so the workbench's own OpenFGA decides: the model writer grants `reader` on `source:<name>` to exactly the
organisations and people its `readers` names, and removes what git no longer declares. A source with no `readers` is
read by nobody. Every read of such a source is checked as it resolves the source it reads, the default dataset included,
whatever else the request names (the dataset list omits it; a descriptor, a page of rows, a row, a search, a signed
link's mint and its serve refuse it, 403), and a signed link stops serving once the person it was signed for is
no longer a reader. What such a read answers is cached by the reader's own browser alone (`Cache-Control: private`). The viewer and search ask the same store as the annotator: beside such a
source the chart gives each of them `auth.fga` (the store's settings and its pod's projected token for it), and a service that
signs people in refuses to start beside such a source without the store, rather than let every check allow, and refuses a
`sjobod` directory stand-in (`identity: none`) outright. A store or model not there by the boot deadline is looked for again
while the service runs, its doors answering 503 until it is found. Only with sign-in off (the local stack, where
everyone is `anon`) does every check allow.

**No credential in git.** A source's properties and storage options are held to an allow-list
(`chart/files/source-keys.json`, the same list the services enforce, `workbench.source_keys`): no key, token, signature,
header or proxy, no location with a user, password or query, and a credential file only under `/var/run/secrets/`. A
store is reached on the workload's own identity: with `storeIdentity.audience` named, the viewer and search mount their
ServiceAccount's token for that audience at `/var/run/secrets/workbench/store/token`, which the source's `storage`
names (S3 web identity, or Azure's `azure_federated_token_file`, `lance_docs/lance/guide/object_store.md`); the store
trusts the cluster's issuer for that role. With none, the store is reached only as the platform otherwise grants the pod.
A public store is read unsigned with `aws_skip_signature`, `google_skip_signature` or `azure_skip_signature` set to
`"true"`; the workbench then asks nobody for an S3 credential, where Lance would first wait about a second at each open
for a machine's metadata service that off AWS never answers (`source_keys.without_a_credential`; measured 2026-12-26 on
pylance 15.0.0: 2.06 s an open of a dataset, and 0.05 s so). A storage base read unsigned by its own `base_<n>.` options
is treated the same (1.0 s and 0.02 s). The list also holds who pays (`aws_request_payer`), the
revision of a Hugging Face repository (`hf_revision`, else `main`), the endpoints and regions of the other stores Lance
reads (`oss_*`, `tos_*`, `cos_*`) and how connections are kept (`read_timeout`, `pool_*`, `http1_only`). Lance ignores an
option it does not know, so a misspelt one is refused here, by name, rather than never noticed.

**External media, and media that moved.** A blob v2 cell may name its media outside its table (an External blob,
`lance_docs/lance/format/table/blob.md`), usually by a path of the machine that wrote it. The workbench reads such a file
only under a location the source declares: its tables' own (a `dir` catalog's root, a `tables` source's directory, a
`namespace` source's `locations`, a lakehouse table's own location) and each `media` entry's `location`. A row naming
anything else (another directory of the pod, a bucket the source never named) is refused before a byte is read, 403
"source '<name>' does not admit this item's media: <where> lies outside the locations it declares". A local file
a row names is opened by the viewer itself, from the top declared location it lies under (one that lies under no other),
one directory at a time without following a link: a link on the way to it, as a directory or as the file, and anything
but a regular file (a FIFO, a device) are refused the same way, a location the source declares beneath another one
included. A declared location whose own path is reached through a link (a claim's mount) still works. A socket, a file the pod may not read and one shorter than its row records
are a 422 "this item's media file at <where> cannot be read". A table whose manifest registers a storage base (`lance_docs/lance/format/table/layout.md` § Base Path System)
outside those locations, reached through a link, not there yet or not walkable is not read at all, 403 "source '<name>'
does not admit table '<table>'"; a shallow clone of a
table the source declares and a branch (under the table's own root) are read. A lakehouse's bases are Sjöbod's to
register, and are read on the table's own store, never a local path. A file that is not where its row resolves to is a 404 "this item's media file is not at <where>". Both hold on every door that reads a blob
(a signed link's mint and its serve, the waveform, the spectrogram, assist's picture), and the player
shows the reason. Where the table names a place the media no longer is, `media` says where it is now: each entry a
`prefix` the table names and the `location` it is read from (both absolute, normalised, with no credential), the first
entry whose prefix holds the row's location applied. No `location` is `/`, or at, under or above `/var/run/secrets` or
`/run/secrets`, where credentials are mounted. A `location` that moves media is a local path on the source's own claim
(under `/var/lib/workbench/sources/<name>`, which the chart holds it to): pylance 13.0.0's Python API reads an object a table does not name only through a table, so media moved between
stores is not read yet. An entry whose `location` is its `prefix` moves nothing and declares where media already lies, a
store prefix included, which Lance then reads on the source's `storage`:

```yaml
  - name: recordings
    kind: namespace
    impl: dir
    claim: recordings
    media:
      - { prefix: /home/ada/lance-audio/input/sv, location: /var/lib/workbench/sources/recordings/input/sv }
      - { prefix: s3://media/films, location: s3://media/films }
```

**Who may write a local source's storage.** What a row names is read only as above, and a table's storage bases are
held to the same locations; but what Lance itself opens inside a table (its manifest, data files and blob sidecars, in the
table's folder or an admitted base) is read as the filesystem gives it, links included, as is a table folder that is
itself a link. So only a writer trusted not to plant a link may write a local source's volume (a claim mounted read-only
into the workbench, written by the pipeline that produces it); a source whose storage anyone else can write is not
confined by the workbench.

**A table the workbench's Lance cannot read.** The viewer, search and the annotator read with the Lance their images carry
(`pylance` in `uv.lock`). A table whose newest version a newer Lance wrote, with a feature or a file format
that one does not know, or whose newest manifest is damaged, is named in its dataset with that reason, on every source,
and the rest of the dataset is read without it, unless the dataset's description needs it. Neither passes by waiting. The
first is mended by a release of the workbench with a newer Lance, or by dropping the table and making it again with an
older one; the second by putting the manifest back, or by dropping the table and making it again (an append and an
overwrite both read the newest manifest first, and fail). A dataset somebody has open finds the table mended within a
minute.

**What is labelled.** A lakehouse's datasets always are. Any other source's are only when git marks it
`annotatable: true` (owner, 2026-11-17: "Only if marked"); an unmarked one's datasets say "<the source's title> can be read
here but not labeled" on every send control, and the annotator refuses to send from it. A marked source's items record their
table and version at send, as a lakehouse's do; a publish names only the lakehouse's tables as its lineage inputs (a
commit names only its own lakehouse's tables), so under the run rule a project holding such items is refused with that
reason, and without it the publish lands naming no input from that source. Every published row names the table and
version its item was read from (`item_table`, `item_table_version`), whatever the source. Labeling needs no lakehouse:
the work people do is kept in the annotator's own Postgres until a publish, so a release with no `kind: sjobod` source
labels every source marked annotatable, and its Publish screen and door say there is nowhere to publish to, as they do
where the `sjobod` source is a directory (`dir`), which has no REST door to post to. A dataset with no workbench descriptor is shown as a plain table; one whose writer stamped a
`lance_media.descriptor` keeps every view it declares.

`make chart-check` renders the chart in each of these shapes: the dev overlay (its demo source among them), a platform's,
a release with no lakehouse (a directory catalog on a claim, marked annotatable, and a bare table on a store), and one with sign-in off
reading one table on a claim.
