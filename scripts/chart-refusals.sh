#!/usr/bin/env bash
# The chart's refusals, rendered: each misconfiguration a template refuses (its `fail`, or a `required` value left out) is
# rendered over the development overlay, and the render must fail with the template's own message. A refusal that stops
# firing, or fires with another message, fails `make chart-check`, so a misconfiguration never reaches a cluster as a
# release that renders. Beside them, the wiring a pod cannot start without is rendered and read back (`carries`).
#
#   bash scripts/chart-refusals.sh        # from the repository root; needs helm
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

APIS=(--api-versions generators.external-secrets.io/v1alpha1/Password)
BASE=(-f deploy/values-dev.yaml)
failed=0
checked=0

# refuses <the message's text> <helm args beyond the base...>: the render fails, and says so in the template's words.
refuses() {
  local message="$1"
  shift
  local out
  checked=$((checked + 1))
  if out="$(helm template workbench chart -n workbench "$@" 2>&1)"; then
    echo "NOT REFUSED: $message" >&2
    echo "  rendered with: $*" >&2
    failed=$((failed + 1))
  elif ! grep -qF -- "$message" <<<"$out"; then
    echo "REFUSED WITH ANOTHER MESSAGE: expected \"$message\"" >&2
    echo "  rendered with: $*" >&2
    echo "  said: $(grep -m1 -i 'error' <<<"$out")" >&2
    failed=$((failed + 1))
  fi
}

# The overlay itself renders: every refusal below is the one change named.
helm template workbench chart -n workbench "${APIS[@]}" "${BASE[@]}" >/dev/null

# deployment <name>: the Deployment of that name among the manifests on stdin.
deployment() {
  awk -v want="$1" '
    /^---/ { if (kind && named) printf "%s", doc; doc = ""; kind = 0; named = 0; next }
    { doc = doc $0 "\n" }
    /^kind: Deployment$/ { kind = 1 }
    $0 == "  name: " want { named = 1 }
    END { if (kind && named) printf "%s", doc }'
}

# carries <what> <line> <helm args beyond the base...>: the viewer's and search's Deployments each render that line.
carries() {
  local what="$1" line="$2"
  shift 2
  local out rendered
  out="$(helm template workbench chart -n workbench "$@" --show-only templates/media.yaml)"
  for service in viewer search; do
    checked=$((checked + 1))
    # Rendered whole first, then searched: piped into `grep -q`, which exits at its first match, the writer could be
    # killed by SIGPIPE mid-document, and under `pipefail` that failed the check for a line that was there.
    rendered="$(deployment "workbench-$service" <<<"$out")"
    if ! grep -qF -- "$line" <<<"$rendered"; then
      echo "NOT CARRIED: workbench-$service renders no \"$line\" ($what)" >&2
      echo "  rendered with: $*" >&2
      failed=$((failed + 1))
    fi
  done
}

# A source the workbench authorizes itself (the overlay's `demo`, read only by its declared readers) is read by the
# viewer and search only through the workbench's own OpenFGA: with sign-in on and no store they refuse to start.
carries "the workbench's store, on" 'WORKBENCH_FGA_ENABLED, value: "true"' "${APIS[@]}" "${BASE[@]}"
carries "the pod's token for the store, as a file" "WORKBENCH_FGA_CREDENTIAL_FILE, value: /var/run/secrets/workbench/fga/token" \
  "${APIS[@]}" "${BASE[@]}"
carries "the pod's token for the store, projected for its audience" 'serviceAccountToken: { path: token, audience: "workbench-openfga"' \
  "${APIS[@]}" "${BASE[@]}"

# renders <what> <template> <Deployment> <line> <helm args beyond the base...>: that Deployment, of that template, renders
# that line.
renders() {
  local what="$1" template="$2" name="$3" line="$4"
  shift 4
  local rendered
  checked=$((checked + 1))
  rendered="$(helm template workbench chart -n workbench "$@" --show-only "templates/$template" | deployment "$name")"
  if ! grep -qF -- "$line" <<<"$rendered"; then
    echo "NOT RENDERED: $name renders no \"$line\" ($what)" >&2
    echo "  rendered with: $*" >&2
    failed=$((failed + 1))
  fi
}

# configures <what> <text> <helm args beyond the base...>: the app's /config.json renders that text.
configures() {
  local what="$1" text="$2"
  shift 2
  local out
  checked=$((checked + 1))
  # Rendered whole before it is read: `grep -q` stops at the first match, and under pipefail the render it cut off
  # would fail the check.
  out="$(helm template workbench chart -n workbench "$@" --show-only templates/app.yaml)"
  if ! grep -qF -- "$text" <<<"$out"; then
    echo "NOT CONFIGURED: the app's /config.json renders no '$text' ($what)" >&2
    echo "  rendered with: $*" >&2
    failed=$((failed + 1))
  fi
}

# A reload signs the person in again from the provider's session where the provider keeps one (on by default), and the
# development overlay keeps it on for rask's dev Dex, whose fixture keeps sessions.
configures "silent sign-in, on by default" 'silentSignIn\":true' "${APIS[@]}" --set auth.oidc.issuer=https://id.example \
  --set auth.oidc.idpId=corp --set auth.oidc.publicOrigin=https://wb.example --set auth.oidc.client.id=workbench-exchange --set auth.oidc.client.secret.name=wb-client \
  --set auth.lakehouse.audience=lakehouse --set 'sources[0].name=lake' --set 'sources[0].kind=rask' \
  --set 'sources[0].uri=https://lakehouse.example' --set auth.fga.apiUrl=https://fga.example \
  --set state.host=pg.example --set secretStore.address=https://bao.example --set state.ca.name=pg-ca \
  --set media.models.embedUrl=http://embed.invalid:8001 --set media.models.rerankUrl=http://rerank.invalid:8002 \
  --set state.proofRecorders.annotator=proofs_annotator --set state.proofRecorders.viewer=proofs_viewer --set state.proofRecorders.search=proofs_search \
  --set 'route.parentRefs[0].name=gw' --set derive.callerIssuer.issuer=https://oidc.cluster.example \
  --set 'derive.callerIssuer.peers[0].ipBlock.cidr=203.0.113.0/24'
configures "silent sign-in, on for the dev Dex" 'silentSignIn\":true' "${APIS[@]}" "${BASE[@]}"

# every <what> <present|absent> <line> <helm args beyond the base...>: each of the three services' Deployments (the viewer,
# search, the annotator) renders that line, or none renders it.
every() {
  local what="$1" want="$2" line="$3"
  shift 3
  local out rendered
  out="$(helm template workbench chart -n workbench "$@")"
  for service in viewer search annotator; do
    checked=$((checked + 1))
    rendered="$(deployment "workbench-$service" <<<"$out")"
    if [ -z "$rendered" ]; then
      echo "NO DEPLOYMENT: workbench-$service ($what)" >&2
      failed=$((failed + 1))
    elif [ "$want" = present ] && ! grep -qF -- "$line" <<<"$rendered"; then
      echo "NOT CARRIED: workbench-$service renders no \"$line\" ($what)" >&2
      failed=$((failed + 1))
    elif [ "$want" = absent ] && grep -qF -- "$line" <<<"$rendered"; then
      echo "CARRIED: workbench-$service renders \"$line\" ($what)" >&2
      failed=$((failed + 1))
    fi
  done
}

# Every setting is one `WORKBENCH_*` name or the service's own: no `MEDIA_*` name is rendered.
every "no MEDIA_* setting" absent "name: MEDIA_" "${APIS[@]}" "${BASE[@]}"
every "the docs switch, by its one name" present "name: WORKBENCH_DOCS," "${APIS[@]}" "${BASE[@]}"
# Each service exports its telemetry as itself, presenting the pod's own token for the gateway's audience, as a file.
every "telemetry on" present 'WORKBENCH_OTEL_ENABLED, value: "true"' "${APIS[@]}" "${BASE[@]}"
every "the OTLP token, as a file" present "WORKBENCH_OTEL_TOKEN_FILE, value: /var/run/secrets/workbench/otlp/token" "${APIS[@]}" "${BASE[@]}"
every "the OTLP token, projected for the gateway's audience" present 'serviceAccountToken: { path: token, audience: "rask-otlp"' \
  "${APIS[@]}" "${BASE[@]}"
every "no OTLP token where the gateway asks none" absent "otlp-identity" "${APIS[@]}" "${BASE[@]}" --set otel.identity.audience=
every "no telemetry while it is off" absent "OTEL_" "${APIS[@]}" "${BASE[@]}" --set otel.enabled=false
# uvicorn's access line prints the path and query (a signed media URL's token, a search's words): off for every service,
# whose app writes one line per request naming its route's template instead.
every "no uvicorn access log" present '"--no-access-log"' "${APIS[@]}" "${BASE[@]}"

# The state database and the secret store are the platform's, given by address: a release naming none is refused, and
# so is one naming no CA for the database or no role or audience at the store.
refuses "state.host: the PostgreSQL the annotator keeps its state on" "${APIS[@]}" "${BASE[@]}" --set state.host=
refuses "state.ca.name: the Secret holding the CA the state database's certificate is verified against" \
  "${APIS[@]}" "${BASE[@]}" --set state.ca.name=
# An export reaches the platform's store as the annotator, so turning it on names the store, its STS audience and the
# grant, or refuses.
refuses "exports.store.url: the S3 address of the store exports write to" "${APIS[@]}" "${BASE[@]}" --set exports.enabled=true \
  --set exports.store.url=
refuses "exports.grants: the s3:// locations the platform granted the workbench to write" "${APIS[@]}" "${BASE[@]}" --set exports.enabled=true \
  --set exports.store.url=http://store:9000 --set exports.grants=null
refuses "exports.store.audience: the audience the store's STS takes a token for" "${APIS[@]}" "${BASE[@]}" --set exports.enabled=true \
  --set exports.store.url=http://store:9000 --set 'exports.grants={s3://workbench-exports}' --set exports.store.audience=
refuses "secretStore.address: the platform's secret store (OpenBao)" "${APIS[@]}" "${BASE[@]}" --set secretStore.address=
refuses "secretStore.roles.viewer: the store's login role bound to this pod's ServiceAccount" \
  "${APIS[@]}" "${BASE[@]}" --set secretStore.roles.viewer=
refuses "secretStore.audience: the audience the store's login role accepts" "${APIS[@]}" "${BASE[@]}" --set secretStore.audience=

# The routes and the network.
refuses "route.parentRefs must name the Gateway" "${APIS[@]}" "${BASE[@]}" --set route.parentRefs=null
refuses "route.doors: /api/../x is not a path" "${APIS[@]}" "${BASE[@]}" --set 'route.doors[0]=/api/../x'
refuses "forwardedAllowIps must not be '*'" "${APIS[@]}" "${BASE[@]}" --set 'forwardedAllowIps=*'
refuses "lifecycle: need teardownSeconds < terminationGracePeriodSeconds - preStopSeconds" \
  "${APIS[@]}" "${BASE[@]}" --set lifecycle.teardownSeconds=60
refuses "state.migratorRole must be a role of its own, not state.role" "${APIS[@]}" "${BASE[@]}" --set state.migratorRole=annotator

# The images.
refuses "image.tag must be set" "${APIS[@]}" "${BASE[@]}" --set image.tag=
refuses "app.image.tag must be set" "${APIS[@]}" "${BASE[@]}" --set app.image.tag=

# Sign-in.
refuses "auth.oidc.issuer: the provider's issuer" "${APIS[@]}" "${BASE[@]}" --set auth.oidc.issuer=
refuses "auth.oidc.audience: the workbench's own audience" "${APIS[@]}" "${BASE[@]}" --set auth.oidc.audience=
refuses "auth.oidc.publicOrigin: the origin the browser addresses the workbench by" \
  "${APIS[@]}" "${BASE[@]}" --set auth.oidc.publicOrigin=
refuses "auth.oidc.idpId=kubernetes is not a person's idp id" "${APIS[@]}" "${BASE[@]}" --set auth.oidc.idpId=kubernetes
refuses "auth.oidc.connectors.local=svc-client is not a person's idp id" \
  "${APIS[@]}" "${BASE[@]}" --set auth.oidc.connectors.local=svc-client
refuses "auth.oidc.subjectClaims are never read beside auth.oidc.connectors" \
  "${APIS[@]}" "${BASE[@]}" --set 'auth.oidc.subjectClaims[0]=sub'
refuses "auth.oidc.providers: http://other.example is not https and is not declared allow_insecure" \
  "${APIS[@]}" "${BASE[@]}" --set 'auth.oidc.providers[0].issuer=http://other.example'
refuses "auth.oidc.providers: https://other.example passes its people's tokens on (forward)" \
  "${APIS[@]}" "${BASE[@]}" --set auth.oidc.dpopRequired=true \
  --set 'auth.oidc.providers[0].issuer=https://other.example' --set 'auth.oidc.providers[0].lakehouse.delegation=forward'
refuses "auth.oidc.connectors names people by Dex's federated_claims, which a token carries only when app.oidc.scopes asks for federated:id" \
  "${APIS[@]}" "${BASE[@]}" --set 'app.oidc.scopes={openid}'
# An exchange is made by the issuer's client, whose secret the platform provides; passing the person's token on needs none.
EXCHANGE=(--set auth.lakehouse.delegation=exchange --set auth.oidc.dpopRequired=true --set app.oidc.dpop=required)
refuses "auth.oidc.client.id: the workbench's confidential client, which exchanges a person's token at the issuer" \
  "${APIS[@]}" "${BASE[@]}" "${EXCHANGE[@]}"
refuses "auth.oidc.client.secret.name: the Secret holding the exchange client's secret" \
  "${APIS[@]}" "${BASE[@]}" "${EXCHANGE[@]}" --set auth.oidc.client.id=workbench-exchange
every "no exchange client where the person's token is passed on" absent "oidc-client" "${APIS[@]}" "${BASE[@]}"
# Each pod's own identity at the lakehouse is its projected token, and it is mounted where a service acts as itself.
refuses "auth.lakehouse.identity.audience: the audience the lakehouse verifies a pod's token for" \
  "${APIS[@]}" "${BASE[@]}" --set auth.lakehouse.identity.audience=
refuses "auth.fga.apiUrl: the platform's OpenFGA" "${APIS[@]}" "${BASE[@]}" --set auth.fga.apiUrl=
refuses "otel.endpoint: the OTLP/HTTP endpoint telemetry is sent to" "${APIS[@]}" "${BASE[@]}" --set otel.endpoint=
refuses "models.endpoint.audience: the audience the model endpoint verifies a caller's token for" \
  "${APIS[@]}" "${BASE[@]}" --set models.endpoint.audience=

# The sources: each a name and a kind, no credential, at most one lakehouse. A source added here is `sources[2]`, past
# the overlay's own two: `--set` on an index the overlay holds merges into that entry rather than replacing it.
refuses "sources: declare at least one source the workbench reads" "${APIS[@]}" "${BASE[@]}" --set sources=null
refuses "sources[2].path is a directory on the source's \`claim\`, and it names none" "${APIS[@]}" "${BASE[@]}" \
  --set 'sources[2].name=t' --set 'sources[2].kind=tables' --set 'sources[2].uri=s3://bucket/t.lance' --set 'sources[2].path=t.lance'
refuses 'sources[1].path "../other" leaves its claim' "${APIS[@]}" "${BASE[@]}" --set 'sources[1].path=../other'
refuses "sources[1].annotatable is true or false, not yes" "${APIS[@]}" "${BASE[@]}" --set 'sources[1].annotatable=yes'
refuses "sources[0].annotatable: a rask lakehouse's datasets are always annotated" "${APIS[@]}" "${BASE[@]}" \
  --set 'sources[0].annotatable=false'

# The demo volume is filled only for a source that reads it.
refuses "demo.enabled fills the claim workbench-demo, and no source names it as its \`claim\`" \
  "${APIS[@]}" "${BASE[@]}" --set 'sources[1].claim=elsewhere'
refuses 'sources[0].name "Lake" is not a DNS label' "${APIS[@]}" "${BASE[@]}" --set 'sources[0].name=Lake'
refuses 'sources: the name "lake" is declared twice' "${APIS[@]}" "${BASE[@]}" \
  --set 'sources[2].name=lake' --set 'sources[2].kind=tables' --set 'sources[2].uri=s3://b/t.lance'
refuses 'sources[0].kind "parquet" is rask, namespace or tables' "${APIS[@]}" "${BASE[@]}" --set 'sources[0].kind=parquet'
refuses "sources: at most one source is a rask lakehouse" "${APIS[@]}" "${BASE[@]}" \
  --set 'sources[2].name=other' --set 'sources[2].kind=rask' --set 'sources[2].uri=http://other.example'
refuses "sources[0].uri: the lakehouse catalog's REST door" "${APIS[@]}" "${BASE[@]}" --set 'sources[0].uri=null'
refuses "sources[0].identity is person or service" "${APIS[@]}" "${BASE[@]}" --set 'sources[0].identity=none'
refuses "sources[0].readers: a lakehouse read as the person decides every read itself" \
  "${APIS[@]}" "${BASE[@]}" --set 'sources[0].readers.orgs[0]=acme'
refuses "sources[0]: a rask lakehouse is reached at its catalog's \`uri\`, never on a claim" \
  "${APIS[@]}" "${BASE[@]}" --set 'sources[0].claim=lake'
refuses "sources[2].impl: the lance-namespace implementation" "${APIS[@]}" "${BASE[@]}" \
  --set 'sources[2].name=ns' --set 'sources[2].kind=namespace'
refuses 'sources[2].impl "nope" takes no declared property a source may name' "${APIS[@]}" "${BASE[@]}" \
  --set 'sources[2].name=ns' --set 'sources[2].kind=namespace' --set 'sources[2].impl=nope'
refuses "sources[2].properties.password is not one a dir source may declare" "${APIS[@]}" "${BASE[@]}" \
  --set 'sources[2].name=ns' --set 'sources[2].kind=namespace' --set 'sources[2].impl=dir' \
  --set 'sources[2].properties.root=/data' --set 'sources[2].properties.password=x'
refuses "sources[2]: a dir source names its \`root\`, or a \`claim\`" "${APIS[@]}" "${BASE[@]}" \
  --set 'sources[2].name=ns' --set 'sources[2].kind=namespace' --set 'sources[2].impl=dir'
refuses "sources[2].locations: the store prefixes its tables may lie under" "${APIS[@]}" "${BASE[@]}" \
  --set 'sources[2].name=ns' --set 'sources[2].kind=namespace' --set 'sources[2].impl=rest' \
  --set 'sources[2].properties.uri=https://ns.example'
refuses "sources[2]: a tables source names its \`uri\`, or a \`path\` on its \`claim\`" "${APIS[@]}" "${BASE[@]}" \
  --set 'sources[2].name=t' --set 'sources[2].kind=tables'
refuses "carries a user or password: a source declares no credential" "${APIS[@]}" "${BASE[@]}" \
  --set 'sources[2].name=t' --set 'sources[2].kind=tables' --set 'sources[2].uri=s3://me:pw@bucket/t.lance'
refuses "carries a query or fragment, as a pre-signed URL does" "${APIS[@]}" "${BASE[@]}" \
  --set 'sources[2].name=t' --set 'sources[2].kind=tables' --set 'sources[2].uri=s3://bucket/t.lance?X-Amz-Signature=1'
refuses "names a credential file outside" "${APIS[@]}" "${BASE[@]}" \
  --set 'sources[2].name=t' --set 'sources[2].kind=tables' --set 'sources[2].uri=s3://bucket/t.lance' \
  --set 'sources[2].storage.aws_web_identity_token_file=/etc/token'
refuses "is not a storage option a source may declare" "${APIS[@]}" "${BASE[@]}" \
  --set 'sources[2].name=t' --set 'sources[2].kind=tables' --set 'sources[2].uri=s3://bucket/t.lance' \
  --set 'sources[2].storage.aws_secret_access_key=x'
# Where a source's external media now lives (`media`): each entry a prefix its tables name and a local location.
refuses "sources[1].media[0].location \"s3://media/sv\" is not a local path" "${APIS[@]}" "${BASE[@]}" \
  --set 'sources[1].media[0].prefix=/old/sv' --set 'sources[1].media[0].location=s3://media/sv'
refuses "sources[1].media[0].prefix \"/old/../sv\" walks up a directory (..)" "${APIS[@]}" "${BASE[@]}" \
  --set 'sources[1].media[0].prefix=/old/../sv' --set 'sources[1].media[0].location=/media/sv'
refuses "sources[1].media[0].location \"/media/sv/\" is not normalised" "${APIS[@]}" "${BASE[@]}" \
  --set 'sources[1].media[0].prefix=/old/sv' --set 'sources[1].media[0].location=/media/sv/'
refuses "sources[1].media[0].prefix \"old/sv\" is not absolute" "${APIS[@]}" "${BASE[@]}" \
  --set 'sources[1].media[0].prefix=old/sv' --set 'sources[1].media[0].location=/var/lib/workbench/sources/demo/sv'
refuses "sources[1].media[0].to is not one a media entry may declare" "${APIS[@]}" "${BASE[@]}" \
  --set 'sources[1].media[0].prefix=/old/sv' --set 'sources[1].media[0].location=/var/lib/workbench/sources/demo/sv' --set 'sources[1].media[0].to=/x'
refuses "sources[1].media[0].location \"/\" is the filesystem's root" "${APIS[@]}" "${BASE[@]}" \
  --set 'sources[1].media[0].prefix=/old/sv' --set 'sources[1].media[0].location=/'
refuses "sources[1].media[0].location \"/var/run/secrets/viewer\" reaches /var/run/secrets, where credentials are mounted" "${APIS[@]}" "${BASE[@]}" \
  --set 'sources[1].media[0].prefix=/var/run/secrets/viewer' --set 'sources[1].media[0].location=/var/run/secrets/viewer'
refuses "sources[1].media[0].location \"/run\" reaches /run/secrets, where credentials are mounted" "${APIS[@]}" "${BASE[@]}" \
  --set 'sources[1].media[0].prefix=/old/sv' --set 'sources[1].media[0].location=/run'
refuses "sources[1].media[0].location \"/media/sv\" is not on the source's claim" "${APIS[@]}" "${BASE[@]}" \
  --set 'sources[1].media[0].prefix=/old/sv' --set 'sources[1].media[0].location=/media/sv'
refuses "sources[1].media[0].location: where that media is read now" "${APIS[@]}" "${BASE[@]}" \
  --set 'sources[1].media[0].prefix=/old/sv'

# The demo loader (`demo.lakehouse`): its Job renders only while enabled, presents its pod's projected token for the
# lakehouse's audience, read from its file, mounts no Secret and takes none through its environment, and is refused while
# anything it needs is missing.
loader() {
  local what="$1" want="$2"
  shift 2
  local out job
  checked=$((checked + 1))
  out="$(helm template workbench chart -n workbench "$@")"
  job="$(awk '/^---/ { if (keep) printf "%s", doc; doc = ""; keep = 0; next } { doc = doc $0 "\n" } /^  name: workbench-demo-load-[0-9a-f]{10}$/ { keep = 1 } END { if (keep) printf "%s", doc }' <<<"$out")"
  if [ "$want" = absent ]; then
    if [ -n "$job" ]; then
      echo "RENDERED: the demo loader's Job ($what)" >&2
      failed=$((failed + 1))
    fi
  elif [ -z "$job" ] || ! grep -qF -- "- /var/run/secrets/workbench/lakehouse/token" <<<"$job" \
    || ! grep -qF -- 'serviceAccountToken: { path: token, audience: "rask-catalog"' <<<"$job" \
    || grep -qE -- "secretName:|secretKeyRef|valueFrom" <<<"$job"; then
    echo "NOT AS DECLARED: the demo loader's Job is missing, or presents other than its pod's projected token ($what)" >&2
    failed=$((failed + 1))
  fi
}
loader "on in the dev overlay, its pod's token a file" present "${APIS[@]}" "${BASE[@]}"
loader "off" absent "${APIS[@]}" "${BASE[@]}" --set demo.lakehouse.enabled=false
refuses "demo.lakehouse.namespace: the <warehouse>\$<namespace> the demo datasets are loaded under" \
  "${APIS[@]}" "${BASE[@]}" --set demo.lakehouse.namespace=
refuses 'demo.lakehouse.namespace "workbench-demo" is not <warehouse>$<namespace>' "${APIS[@]}" "${BASE[@]}" --set demo.lakehouse.namespace=workbench-demo
refuses "demo.lakehouse.enabled loads the demo datasets into the release's rask lakehouse as its own pod" \
  "${APIS[@]}" "${BASE[@]}" --set 'sources[0].kind=namespace' --set 'sources[0].impl=dir' --set 'sources[0].properties.root=/data' \
  --set 'sources[0].readers.orgs[0]=acme' --set 'sources[0].uri=null'

# derive (ADR 0043) verifies its callers against the cluster's issuer, and its policy names where that issuer's key set
# is read.
refuses "derive.callerIssuer.issuer: the cluster's ServiceAccount issuer whose tokens derive verifies" \
  "${APIS[@]}" "${BASE[@]}" --set derive.callerIssuer.issuer=
refuses "derive.callerIssuer.peers: where derive reads the issuer's key set, as NetworkPolicy egress peers" \
  "${APIS[@]}" "${BASE[@]}" --set 'derive.callerIssuer.peers=null'
refuses "derive.dns.to: the cluster DNS's pods, as NetworkPolicy egress peers" "${APIS[@]}" "${BASE[@]}" --set 'derive.dns.to=null'

# confined <what> <expected spec as YAML> <helm args...>: derive's NetworkPolicy (`workbench-derive`) is rendered with
# exactly that spec: ingress from the viewer's pods alone, egress to the viewer's port, the key set's peers on their
# ports and the DNS peers on 53, and no rule more (an empty rule, `- {}`, admits everything).
confined() {
  local what="$1" expected="$2"
  shift 2
  checked=$((checked + 1))
  if ! helm template workbench chart -n workbench "$@" --show-only templates/derive.yaml \
    | EXPECTED="$expected" uv run --no-sync python -c '
import os, sys, yaml
policies = [d for d in yaml.safe_load_all(sys.stdin) if d and d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "workbench-derive"]
sys.exit(0 if [p["spec"] for p in policies] == [yaml.safe_load(os.environ["EXPECTED"])] else 1)'; then
    echo "NOT CONFINED: derive's NetworkPolicy is not exactly as declared ($what)" >&2
    echo "  rendered with: $*" >&2
    failed=$((failed + 1))
  fi
}
DERIVE_SELECTOR='{app.kubernetes.io/name: workbench, app.kubernetes.io/instance: workbench, app.kubernetes.io/component: derive}'
VIEWER_PEER='[{podSelector: {matchLabels: {app.kubernetes.io/name: workbench, app.kubernetes.io/instance: workbench, app.kubernetes.io/component: viewer}}}]'
DNS_RULE="{to: [{namespaceSelector: {matchLabels: {kubernetes.io/metadata.name: kube-system}}, podSelector: {matchLabels: {k8s-app: kube-dns}}}], ports: [{protocol: UDP, port: 53}, {protocol: TCP, port: 53}]}"
confined "the dev overlay: the issuer mirror's pods on 8080" "{podSelector: {matchLabels: $DERIVE_SELECTOR}, policyTypes: [Ingress, Egress],
  ingress: [{from: $VIEWER_PEER, ports: [{protocol: TCP, port: 8103}]}],
  egress: [{to: $VIEWER_PEER, ports: [{protocol: TCP, port: 8101}]},
    {to: [{podSelector: {matchLabels: {app.kubernetes.io/name: openfga-issuer-mirror, app.kubernetes.io/instance: workbench-openfga}}}], ports: [{protocol: TCP, port: 8080}]},
    $DNS_RULE]}" "${APIS[@]}" "${BASE[@]}"
confined "rendered with network policies off, sign-in off: no key set to reach" "{podSelector: {matchLabels: $DERIVE_SELECTOR}, policyTypes: [Ingress, Egress],
  ingress: [{from: $VIEWER_PEER, ports: [{protocol: TCP, port: 8103}]}],
  egress: [{to: $VIEWER_PEER, ports: [{protocol: TCP, port: 8101}]}, $DNS_RULE]}" \
  "${APIS[@]}" "${BASE[@]}" --set networkPolicy.enabled=false --set auth.enabled=false --set demo.lakehouse.enabled=false

# tenant <what> <expected> <helm args...>: the lakehouse resources (rask.dev/v1alpha1) the render declares, each its kind,
# name and spec, are exactly the YAML list <expected>, in any order.
tenant() {
  local what="$1" expected="$2"
  shift 2
  checked=$((checked + 1))
  if ! helm template workbench chart -n workbench "$@" | EXPECTED="$expected" uv run --no-sync python -c '
import os, sys, yaml
declared = sorted([{"kind": d["kind"], "name": d["metadata"]["name"], "spec": d["spec"]} for d in yaml.safe_load_all(sys.stdin) if d and d["apiVersion"] == "rask.dev/v1alpha1"], key=lambda r: (r["kind"], r["name"]))
if declared != sorted(yaml.safe_load(os.environ["EXPECTED"]), key=lambda r: (r["kind"], r["name"])):
    print("  rendered:", yaml.safe_dump(declared, sort_keys=False), file=sys.stderr)
    sys.exit(1)'; then
    echo "NOT DECLARED AS EXPECTED: the lakehouse resources ($what)" >&2
    echo "  rendered with: $*" >&2
    failed=$((failed + 1))
  fi
}
# one_resource <what> <kind> <name> <expected spec> <helm args...>: the render (of release $RELEASE in namespace $NS,
# `workbench` in `workbench` unless set) declares that one lakehouse resource with exactly that spec.
one_resource() {
  local what="$1" kind="$2" name="$3" expected="$4"
  shift 4
  checked=$((checked + 1))
  if ! helm template "${RELEASE:-workbench}" chart -n "${NS:-workbench}" "$@" | KIND="$kind" NAME="$name" EXPECTED="$expected" uv run --no-sync python -c '
import os, sys, yaml
specs = [d["spec"] for d in yaml.safe_load_all(sys.stdin) if d and d["apiVersion"] == "rask.dev/v1alpha1" and d["kind"] == os.environ["KIND"] and d["metadata"]["name"] == os.environ["NAME"]]
if specs != [yaml.safe_load(os.environ["EXPECTED"])]:
    print("  rendered:", specs, file=sys.stderr)
    sys.exit(1)'; then
    echo "NOT DECLARED AS EXPECTED: $kind $name ($what)" >&2
    echo "  rendered with: $*" >&2
    failed=$((failed + 1))
  fi
}
SA='kubernetes~system:serviceaccount:workbench'
# The dev Dex's people, as rask's catalog names them (`dex~<userID>`, rask's deploy/fixtures/dex/chart/values.yaml).
ALICE='dex~08a8684b-db88-4b73-90a9-3cd1661f5466'
tenant "the dev overlay: the workbench's project and its admin, its two warehouses, its pods' grants and four dev people's reads (erin left out)" "
- {kind: LakehouseProject, name: workbench, spec: {id: workbench, admins: ['$ALICE'], adopt: true}}
- {kind: LakehouseWarehouse, name: annotations, spec: {projectRef: {name: workbench}, id: annotations, bucket: annotations, adopt: true}}
- {kind: LakehouseWarehouse, name: workbench-demo, spec: {projectRef: {name: workbench}, id: workbench-demo, bucket: workbench-demo}}
- {kind: LakehouseGrant, name: workbench-annotator-publishes-annotations, spec: {target: {warehouseRef: {name: annotations}}, relation: writer, principal: '$SA:workbench-annotator'}}
- {kind: LakehouseGrant, name: workbench-annotator-reads-demo, spec: {target: {warehouseRef: {name: workbench-demo}}, relation: reader, principal: '$SA:workbench-annotator'}}
- {kind: LakehouseGrant, name: workbench-demo-load-writes-demo, spec: {target: {warehouseRef: {name: workbench-demo}}, relation: writer, principal: '$SA:workbench-demo-load'}}
- {kind: LakehouseGrant, name: workbench-viewer-reads-demo, spec: {target: {warehouseRef: {name: workbench-demo}}, relation: reader, principal: '$SA:workbench-viewer'}}
- {kind: LakehouseGrant, name: workbench-demo-reader-alice, spec: {target: {warehouseRef: {name: workbench-demo}}, relation: reader, principal: '$ALICE'}}
- {kind: LakehouseGrant, name: workbench-demo-reader-bob, spec: {target: {warehouseRef: {name: workbench-demo}}, relation: reader, principal: 'dex~1b6e2f5a-7c4d-4e9b-9f1a-2d3c4b5a6e7f'}}
- {kind: LakehouseGrant, name: workbench-demo-reader-carol, spec: {target: {warehouseRef: {name: workbench-demo}}, relation: reader, principal: 'dex~718ae9f8-ab91-403e-a07c-cd1caf667cce'}}
- {kind: LakehouseGrant, name: workbench-demo-reader-dave, spec: {target: {warehouseRef: {name: workbench-demo}}, relation: reader, principal: 'dex~a7d3182d-0d75-4ce6-930f-dcb5c0d9f8ad'}}
" "${APIS[@]}" "${BASE[@]}"
# A pod's grant names its ServiceAccount by the release that makes it: another release, in another namespace, names its
# own (the demo's claim off: the overlay's demo source names the claim of a release called `workbench`).
RELEASE=wb NS=team-a one_resource "the annotator's grant, released as wb in team-a" LakehouseGrant workbench-annotator-publishes-annotations \
  "{target: {warehouseRef: {name: annotations}}, relation: writer, principal: 'kubernetes~system:serviceaccount:team-a:wb-annotator'}" \
  "${APIS[@]}" "${BASE[@]}" --set demo.enabled=false
tenant "the chart's defaults, with a platform's required values: none" "[]" "${APIS[@]}" --set state.host=pg.example \
  --set secretStore.address=https://bao.example --set state.ca.name=pg-ca \
  --set media.models.embedUrl=http://embed.invalid:8001 --set media.models.rerankUrl=http://rerank.invalid:8002 \
  --set state.proofRecorders.annotator=proofs_annotator --set state.proofRecorders.viewer=proofs_viewer --set state.proofRecorders.search=proofs_search \
  --set auth.oidc.issuer=https://id.example --set auth.oidc.idpId=corp --set auth.oidc.publicOrigin=https://wb.example \
  --set auth.oidc.client.id=workbench-exchange --set auth.oidc.client.secret.name=wb-client --set auth.lakehouse.audience=lakehouse \
  --set 'sources[0].name=lake' --set 'sources[0].kind=rask' --set 'sources[0].uri=https://lakehouse.example' \
  --set auth.fga.apiUrl=https://fga.example --set 'route.parentRefs[0].name=gw' --set derive.callerIssuer.issuer=https://oidc.cluster.example \
  --set 'derive.callerIssuer.peers[0].ipBlock.cidr=203.0.113.0/24'
tenant "the dev overlay with the tenant off: none" "[]" "${APIS[@]}" "${BASE[@]}" --set lakehouseTenant.enabled=false
# A grant on a namespace of a declared warehouse, to the members of a declared role.
one_resource "a grant on a namespace, to a role's members" LakehouseGrant demo-annotators-read \
  "{target: {namespace: {warehouseRef: {name: workbench-demo}, path: [demo]}}, relation: reader, roleRef: {name: annotators}}" \
  "${APIS[@]}" "${BASE[@]}" --set lakehouseTenant.roles.annotators.projectRef.name=workbench --set lakehouseTenant.roles.annotators.name=annotators \
  --set 'lakehouseTenant.grants.demo-annotators-read.target.namespace.warehouseRef.name=workbench-demo' \
  --set 'lakehouseTenant.grants.demo-annotators-read.target.namespace.path[0]=demo' \
  --set lakehouseTenant.grants.demo-annotators-read.relation=reader --set lakehouseTenant.grants.demo-annotators-read.roleRef.name=annotators
# A resource names only resources in its own Kubernetes namespace (rask's ADR 0235 §5), which are this chart's: a
# reference to one it does not declare would wait for ever.
refuses "lakehouseTenant.grants.workbench-viewer-reads-demo names LakehouseWarehouse \"undeclared\", which lakehouseTenant.warehouses does not declare" \
  "${APIS[@]}" "${BASE[@]}" --set 'lakehouseTenant.grants.workbench-viewer-reads-demo.target.warehouseRef.name=undeclared'
refuses "lakehouseTenant.warehouses.workbench-demo names LakehouseProject \"undeclared\", which lakehouseTenant.projects does not declare" \
  "${APIS[@]}" "${BASE[@]}" --set 'lakehouseTenant.warehouses.workbench-demo.projectRef.name=undeclared'
refuses "lakehouseTenant.grants.on-project names LakehouseProject \"undeclared\", which lakehouseTenant.projects does not declare" \
  "${APIS[@]}" "${BASE[@]}" --set lakehouseTenant.grants.on-project.target.projectRef.name=undeclared --set lakehouseTenant.grants.on-project.relation=reader \
  --set lakehouseTenant.grants.on-project.account=viewer
refuses "lakehouseTenant.grants.on-namespace names LakehouseWarehouse \"undeclared\", which lakehouseTenant.warehouses does not declare" \
  "${APIS[@]}" "${BASE[@]}" --set lakehouseTenant.grants.on-namespace.target.namespace.warehouseRef.name=undeclared \
  --set 'lakehouseTenant.grants.on-namespace.target.namespace.path[0]=demo' --set lakehouseTenant.grants.on-namespace.relation=reader \
  --set lakehouseTenant.grants.on-namespace.account=viewer
refuses "lakehouseTenant.grants.to-role names LakehouseRole \"undeclared\", which lakehouseTenant.roles does not declare" \
  "${APIS[@]}" "${BASE[@]}" --set lakehouseTenant.grants.to-role.target.warehouseRef.name=workbench-demo --set lakehouseTenant.grants.to-role.relation=reader \
  --set lakehouseTenant.grants.to-role.roleRef.name=undeclared
refuses "lakehouseTenant.grants.on-namespace: target.namespace names no warehouseRef, the warehouse the namespace is in" \
  "${APIS[@]}" "${BASE[@]}" --set 'lakehouseTenant.grants.on-namespace.target.namespace.path[0]=demo' \
  --set lakehouseTenant.grants.on-namespace.relation=reader --set lakehouseTenant.grants.on-namespace.account=viewer
refuses "lakehouseTenant.grants.workbench-viewer-reads-demo names both account and principal: one grant is to one principal" \
  "${APIS[@]}" "${BASE[@]}" --set lakehouseTenant.grants.workbench-viewer-reads-demo.principal=dex~someone
# The warehouses the release writes to are the tenant's, with the writing pod's grant there.
refuses "publish.warehouse \"labels\" is no warehouse lakehouseTenant.warehouses declares" "${APIS[@]}" "${BASE[@]}" --set publish.warehouse=labels
refuses "publish.warehouse \"annotations\": no grant in lakehouseTenant.grants gives the annotator (account annotator) writer on it" \
  "${APIS[@]}" "${BASE[@]}" --set lakehouseTenant.grants.workbench-annotator-publishes-annotations.relation=reader
refuses "demo.lakehouse.namespace \"elsewhere\$demo\": \"elsewhere\" is no warehouse lakehouseTenant.warehouses declares" \
  "${APIS[@]}" "${BASE[@]}" --set 'demo.lakehouse.namespace=elsewhere$demo'
refuses "demo.lakehouse.namespace \"workbench-demo\$demo\": no grant in lakehouseTenant.grants gives the demo loader (account demo-load) writer on \"workbench-demo\"" \
  "${APIS[@]}" "${BASE[@]}" --set lakehouseTenant.grants.workbench-demo-load-writes-demo.account=viewer
# The loader waits for its warehouse and its grant there, and says so, before the Job's own deadline stops it.
refuses "demo.lakehouse.waitSeconds (600) must end before demo.lakehouse.activeDeadlineSeconds (600)" \
  "${APIS[@]}" "${BASE[@]}" --set demo.lakehouse.waitSeconds=600

# available <what> <checker args...> -- <helm args...>: every service renders its replicas, its disruption budget, its
# spread and its routes' timeouts, and an autoscaler only where one is on (`scripts/available_services.py`).
available() {
  local what="$1"
  shift
  local checker=()
  while [ "$1" != "--" ]; do
    checker+=("$1")
    shift
  done
  shift
  checked=$((checked + 1))
  if ! helm template workbench chart -n workbench "$@" | uv run --no-sync python scripts/available_services.py "${checker[@]}"; then
    echo "  ($what) rendered with: $*" >&2
    failed=$((failed + 1))
  fi
}
available "the dev overlay" -- "${APIS[@]}" "${BASE[@]}"
available "a platform's values" -- "${APIS[@]}" --set state.host=pg.example --set secretStore.address=https://bao.example --set state.ca.name=pg-ca \
  --set media.models.embedUrl=http://embed.invalid:8001 --set media.models.rerankUrl=http://rerank.invalid:8002 \
  --set state.proofRecorders.annotator=proofs_annotator --set state.proofRecorders.viewer=proofs_viewer --set state.proofRecorders.search=proofs_search \
  --set auth.oidc.issuer=https://id.example --set auth.oidc.idpId=corp --set auth.oidc.publicOrigin=https://wb.example \
  --set auth.oidc.client.id=workbench-exchange --set auth.oidc.client.secret.name=wb-client --set auth.lakehouse.audience=lakehouse \
  --set 'sources[0].name=lake' --set 'sources[0].kind=rask' --set 'sources[0].uri=https://lakehouse.example' \
  --set auth.fga.apiUrl=https://fga.example --set 'route.parentRefs[0].name=gw' --set derive.callerIssuer.issuer=https://oidc.cluster.example \
  --set 'derive.callerIssuer.peers[0].ipBlock.cidr=203.0.113.0/24'
available "search and the viewer autoscaled" --autoscaled search --autoscaled viewer -- "${APIS[@]}" "${BASE[@]}" \
  --set media.search.autoscaling.enabled=true --set media.viewer.autoscaling.enabled=true
refuses "media.search.autoscaling.maxReplicas (1) is below media.search.replicas (2)" "${APIS[@]}" "${BASE[@]}" \
  --set media.search.autoscaling.enabled=true --set media.search.autoscaling.maxReplicas=1
# A live stream lasts `live.streamSeconds`, and the annotator's route must not cut it first.
refuses "route.timeoutSeconds (300) must outlast live.streamSeconds (300): a route that times out first cuts every live stream" \
  "${APIS[@]}" "${BASE[@]}" --set route.timeoutSeconds=300
# An assist ask waits up to `models.endpoint.timeoutSeconds` for the endpoint, and the annotator's route must not cut it.
refuses "route.timeoutSeconds (400) must outlast models.endpoint.timeoutSeconds (600): a route that times out first cuts an assist ask the annotator would answer" \
  "${APIS[@]}" "${BASE[@]}" --set route.timeoutSeconds=400 --set models.endpoint.timeoutSeconds=600
# A search waits up to `modelsDeadlineSeconds` for its model calls, and its route must not cut it.
refuses "media.search.routeTimeoutSeconds (100) must outlast media.search.modelsDeadlineSeconds (100): a route that times out first cuts a search the service would answer" \
  "${APIS[@]}" "${BASE[@]}" --set media.search.routeTimeoutSeconds=100
renders "search's deadline for its model calls" media.yaml workbench-search 'WORKBENCH_MODELS_DEADLINE_SECONDS, value: "100"' "${APIS[@]}" "${BASE[@]}"
# A proof accepted at one replica is refused at every other: every service that checks proofs records them in the
# annotator's database, as a role of its own.
refuses "state.proofRecorders.viewer: the base role viewer records the DPoP proofs it accepts as, which the platform makes" "${APIS[@]}" "${BASE[@]}" \
  --set state.proofRecorders.viewer=
renders "the viewer's proof recorder" media.yaml workbench-viewer 'WORKBENCH_PROOFS_ROLE, value: "proofs_viewer"' "${APIS[@]}" "${BASE[@]}"
renders "search's proof recorder" media.yaml workbench-search 'WORKBENCH_PROOFS_ROLE, value: "proofs_search"' "${APIS[@]}" "${BASE[@]}"
renders "the annotator's proof recorder" annotator.yaml workbench-annotator 'WORKBENCH_PROOFS_ROLE, value: "proofs_annotator"' "${APIS[@]}" "${BASE[@]}"
migration="$(helm template workbench chart -n workbench "${APIS[@]}" "${BASE[@]}" --show-only templates/annotator-migrate.yaml)"
checked=$((checked + 1))
if ! grep -qF -- 'ANNOTATOR_STATE_PROOF_RECORDERS, value: "[\"proofs_annotator\",\"proofs_search\",\"proofs_viewer\"]"' <<<"$migration"; then
  echo "NOT RENDERED: the migration Job grants no proof recorders" >&2
  failed=$((failed + 1))
fi
renders "the dev overlay's search asks the model stand-in" media.yaml workbench-search 'WORKBENCH_EMBED_URL, value: "http://workbench-model-stand-in:8120"' "${APIS[@]}" "${BASE[@]}"
# Search's semantic and reranked queries, and the viewer's report on them, reach the model servers the release names.
refuses "media.models.embedUrl: the text-embedding server search's semantic queries ask" "${APIS[@]}" "${BASE[@]}" \
  --set media.models.embedUrl=
refuses "media.models.rerankUrl: the reranking server search's reranked queries ask" "${APIS[@]}" "${BASE[@]}" \
  --set media.models.rerankUrl=
carries "the embedding server the release names" 'WORKBENCH_EMBED_URL, value: "http://embed.example:8001"' "${APIS[@]}" "${BASE[@]}" \
  --set media.models.embedUrl=http://embed.example:8001

if [ "$failed" -gt 0 ]; then
  echo "$failed of $checked checks did not hold as declared" >&2
  exit 1
fi
echo "the chart passes all $checked checks: each misconfiguration refused with its own message, each wiring carried"
