{{- /* Every object is named from the release (`<release>-<component>`) and labelled with the workbench's name, the
release and its component, so two releases in one namespace never share a name or a selector. */ -}}
{{- define "annotator.name" -}}{{ printf "%s-annotator" .Release.Name }}{{- end -}}

{{- define "annotator.selector" -}}
app.kubernetes.io/name: workbench
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: annotator
{{- end -}}

{{- /* The demo volume's claim (`demo`), which the demo source names as its `claim`. */ -}}
{{- define "workbench.demoClaim" -}}{{ printf "%s-demo" .Release.Name }}{{- end -}}


{{- define "annotator.otlpEndpoint" -}}{{ required "otel.endpoint: the OTLP/HTTP endpoint telemetry is sent to" .Values.otel.endpoint }}{{- end -}}

{{- /* A service's telemetry (`workbench.otel`): with `otel.enabled`, its traces, metrics and logs (the audit trail on
its own instrumentation scope, `workbench.audit`, which routing to a table of its own is the gateway's job) go over OTLP/HTTP to `otel.endpoint` under the service's own name, and,
where the gateway asks who sends (`otel.identity.audience`), each export presents the pod's own ServiceAccount token
for that audience, projected by the kubelet and read when the export is sent: no telemetry credential exists. Off, the
service sends nothing. `service.version` is the tag of the image the pod runs, each service's own: the chart's version says
nothing of the code. Called with (list $ <service> <image tag>). */ -}}
{{- define "workbench.otelEnv" -}}
{{- $root := index . 0 -}}{{- $service := index . 1 -}}{{- $o := $root.Values.otel -}}
{{- if $o.enabled }}
- { name: WORKBENCH_OTEL_ENABLED, value: "true" }
- { name: OTEL_EXPORTER_OTLP_ENDPOINT, value: {{ include "annotator.otlpEndpoint" $root | quote }} }
- { name: OTEL_EXPORTER_OTLP_PROTOCOL, value: "http/protobuf" }
- { name: OTEL_METRIC_EXPORT_INTERVAL, value: "5000" }
- { name: OTEL_SERVICE_NAME, value: {{ $service | quote }} }
- { name: OTEL_RESOURCE_ATTRIBUTES, value: "service.namespace=workbench,deployment.environment.name={{ $o.environment }},service.version={{ index . 2 }}" }
{{- if $o.identity.audience }}
- { name: WORKBENCH_OTEL_TOKEN_FILE, value: /var/run/secrets/workbench/otlp/token }
{{- end }}
{{- end }}
{{- end -}}

{{- define "workbench.otelMount" -}}
{{- if and .Values.otel.enabled .Values.otel.identity.audience }}
- { name: otlp-identity, mountPath: /var/run/secrets/workbench/otlp, readOnly: true }
{{- end }}
{{- end -}}

{{- define "workbench.otelVolume" -}}
{{- if and .Values.otel.enabled .Values.otel.identity.audience }}
# The pod's own identity at the telemetry gateway, for that audience alone.
- name: otlp-identity
  projected:
    sources:
      - serviceAccountToken: { path: token, audience: {{ .Values.otel.identity.audience | quote }}, expirationSeconds: {{ .Values.otel.identity.expirationSeconds }} }
{{- end }}
{{- end -}}

{{- /* The sources the services read (`workbench.sources`), validated here so a release that could not be read as
written fails at render: each a DNS-label `name`, one of three kinds, at most one `sjobod` lakehouse (by its catalog's REST
`uri`, read as the person or as the workbench, never as nobody), a `namespace` by its lance-namespace `impl`, a `tables`
source by its `uri` or by a `path` on its `claim`. A declaration carries no credential: every property and storage
option must be on the allow-list `files/source-keys.json` holds (the services enforce the same list,
`workbench.source_keys`, and `make chart-check` fails when the two differ), a credential file must lie under its mount
root, and no location carries a user, a password, a query or a fragment. A source the workbench decides for (any but a
lakehouse read as the person) names its `readers`, organisations and principal keys the model writer grants `reader` on
`source:<name>`; with none, nobody reads it. A source with a `claim` reads a PersistentVolumeClaim mounted read-only at
`/var/lib/workbench/sources/<name>`: a `namespace` source's `dir` root, or a `tables` source's directory, at the
`path` it names on the claim (never outside it). A lakehouse's datasets are always annotated; any other source's only
when it is marked `annotatable: true` (a boolean, `workbench.sources.annotatable`), with or without a lakehouse
beside it: work in progress is the annotator's own, and only a publish needs a lakehouse. The declaration
rendered is the file every service reads (`WORKBENCH_SOURCES_FILE`). */ -}}
{{- define "workbench.sources" -}}
{{- $keys := .Files.Get "files/source-keys.json" | fromJson -}}
{{- $declared := list -}}
{{- $names := dict -}}
{{- $lakehouses := 0 -}}
{{- range $i, $s := .Values.sources -}}
{{- if not (regexMatch "^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$" (toString $s.name)) }}{{ fail (printf "sources[%d].name %q is not a DNS label" $i (toString $s.name)) }}{{ end -}}
{{- if hasKey $names $s.name }}{{ fail (printf "sources: the name %q is declared twice" $s.name) }}{{ end -}}
{{- $_ := set $names $s.name true -}}
{{- $out := dict "name" $s.name "kind" $s.kind "title" ($s.title | default "") -}}
{{- $mount := printf "/var/lib/workbench/sources/%s" $s.name -}}
{{- if and $s.path (not $s.claim) }}{{ fail (printf "sources[%d].path is a directory on the source's `claim`, and it names none" $i) }}{{ end -}}
{{- if regexMatch "(^|/)\\.\\.(/|$)" (toString ($s.path | default "")) }}{{ fail (printf "sources[%d].path %q leaves its claim" $i (toString $s.path)) }}{{ end -}}
{{- $decides := true -}}
{{- if eq $s.kind "sjobod" -}}
{{- $lakehouses = add1 $lakehouses -}}
{{- $_ := set $out "uri" (required (printf "sources[%d].uri: the lakehouse catalog's REST door" $i) $s.uri) -}}
{{- include "workbench.checkLocation" (list (printf "sources[%d].uri" $i) $s.uri) -}}
{{- $_ := set $out "identity" ($s.identity | default "person") -}}
{{- if not (has $out.identity (list "person" "service")) }}{{ fail (printf "sources[%d].identity is person or service: a lakehouse's REST door is never read as nobody" $i) }}{{ end -}}
{{- $decides = eq $out.identity "service" -}}
{{- if and $s.readers (not $decides) }}{{ fail (printf "sources[%d].readers: a lakehouse read as the person decides every read itself" $i) }}{{ end -}}
{{- if $s.delimiter }}{{ $_ := set $out "delimiter" $s.delimiter }}{{ end -}}
{{- else if eq $s.kind "namespace" -}}
{{- $_ := set $out "impl" (required (printf "sources[%d].impl: the lance-namespace implementation" $i) $s.impl) -}}
{{- $allowed := index $keys.namespaceProperties $s.impl | default list -}}
{{- if not (hasKey $keys.namespaceProperties $s.impl) }}{{ fail (printf "sources[%d].impl %q takes no declared property a source may name: one of %s" $i $s.impl (keys $keys.namespaceProperties | sortAlpha | join ", ")) }}{{ end -}}
{{- $properties := deepCopy ($s.properties | default dict) -}}
{{- if $s.claim }}{{ $_ := set $properties "root" (printf "%s/%s" $mount ($s.path | default "" | trimPrefix "/") | trimSuffix "/") }}{{ end -}}
{{- range $k, $v := $properties }}
{{- if not (has $k $allowed) }}{{ fail (printf "sources[%d].properties.%s is not one a %s source may declare (allowed: %s)" $i $k $s.impl (join ", " $allowed)) }}{{ end -}}
{{- if has $k (list "uri" "root") }}{{ include "workbench.checkLocation" (list (printf "sources[%d].properties.%s" $i $k) $v) }}{{ end -}}
{{- end -}}
{{- if and (eq $s.impl "dir") (not (hasKey $properties "root")) }}{{ fail (printf "sources[%d]: a dir source names its `root`, or a `claim`" $i) }}{{ end -}}
{{- $locations := $s.locations | default list -}}
{{- if and (ne $s.impl "dir") (empty $locations) }}{{ fail (printf "sources[%d].locations: the store prefixes its tables may lie under" $i) }}{{ end -}}
{{- range $locations }}{{ include "workbench.checkLocation" (list (printf "sources[%d].locations" $i) .) }}{{ end -}}
{{- include "workbench.checkStorage" (list $keys (printf "sources[%d].storage" $i) ($s.storage | default dict)) -}}
{{- $_ := set $out "properties" $properties -}}
{{- $_ := set $out "storage" ($s.storage | default dict) -}}
{{- if $locations }}{{ $_ := set $out "locations" $locations }}{{ end -}}
{{- else if eq $s.kind "tables" -}}
{{- $uri := ternary (printf "%s/%s" $mount ($s.path | default "" | trimPrefix "/")) ($s.uri | default "") (not (empty $s.claim)) | trimSuffix "/" -}}
{{- if empty $uri }}{{ fail (printf "sources[%d]: a tables source names its `uri`, or a `path` on its `claim`" $i) }}{{ end -}}
{{- include "workbench.checkLocation" (list (printf "sources[%d].uri" $i) $uri) -}}
{{- include "workbench.checkStorage" (list $keys (printf "sources[%d].storage" $i) ($s.storage | default dict)) -}}
{{- $_ := set $out "uri" $uri -}}
{{- $_ := set $out "storage" ($s.storage | default dict) -}}
{{- else -}}
{{- fail (printf "sources[%d].kind %q is sjobod, namespace or tables" $i (toString $s.kind)) -}}
{{- end -}}
{{- range $j, $m := ($s.media | default list) -}}
{{- if not (kindIs "map" $m) }}{{ fail (printf "sources[%d].media[%d] is a `prefix` and a `location`" $i $j) }}{{ end -}}
{{- range $k, $_ := $m }}{{ if not (has $k $keys.media) }}{{ fail (printf "sources[%d].media[%d].%s is not one a media entry may declare (allowed: %s)" $i $j $k (join ", " $keys.media)) }}{{ end }}{{ end -}}
{{- include "workbench.checkMediaLocation" (list (printf "sources[%d].media[%d].prefix" $i $j) (required (printf "sources[%d].media[%d].prefix: the location its tables name" $i $j) $m.prefix) false) -}}
{{- include "workbench.checkMediaLocation" (list (printf "sources[%d].media[%d].location" $i $j) (required (printf "sources[%d].media[%d].location: where that media is read now" $i $j) $m.location) (ne (toString $m.location) (toString $m.prefix))) -}}
{{- $at := trimPrefix "file://" (toString $m.location) -}}
{{- if hasPrefix "/" $at -}}
{{- if eq $at "/" }}{{ fail (printf "sources[%d].media[%d].location %q is the filesystem's root" $i $j $at) }}{{ end -}}
{{- range $keys.credentialRoots }}{{ if or (eq $at .) (hasPrefix (printf "%s/" .) $at) (hasPrefix (printf "%s/" $at) .) }}{{ fail (printf "sources[%d].media[%d].location %q reaches %s, where credentials are mounted" $i $j $at .) }}{{ end }}{{ end -}}
{{- if not (and $s.claim (hasPrefix (printf "%s/" $mount) (printf "%s/" $at))) }}{{ fail (printf "sources[%d].media[%d].location %q is not on the source's claim: a local location lies under %s, which the pod mounts" $i $j $at $mount) }}{{ end -}}
{{- end -}}
{{- end -}}
{{- if $s.media }}{{ $_ := set $out "media" $s.media }}{{ end -}}
{{- if and $s.claim (eq $s.kind "sjobod") }}{{ fail (printf "sources[%d]: a Sjöbod lakehouse is reached at its catalog's `uri`, never on a claim" $i) }}{{ end -}}
{{- if hasKey $s "annotatable" -}}
{{- if eq $s.kind "sjobod" }}{{ fail (printf "sources[%d].annotatable: a Sjöbod lakehouse's datasets are always annotated" $i) }}{{ end -}}
{{- if not (kindIs "bool" $s.annotatable) }}{{ fail (printf "sources[%d].annotatable is true or false, not %v" $i $s.annotatable) }}{{ end -}}
{{- $_ := set $out "annotatable" $s.annotatable -}}
{{- end -}}
{{- if and $decides $s.readers }}{{ $_ := set $out "readers" (dict "orgs" ($s.readers.orgs | default list) "people" ($s.readers.people | default list)) }}{{ end -}}
{{- $declared = append $declared $out -}}
{{- end -}}
{{- if empty $declared }}{{ fail "sources: declare at least one source the workbench reads" }}{{ end -}}
{{- if gt $lakehouses 1 }}{{ fail "sources: at most one source is a Sjöbod lakehouse" }}{{ end -}}
{{- toJson (dict "sources" $declared) -}}
{{- end -}}

{{- /* Fails the render when a location carries a user, a password, a query or a fragment: a credential travels in each. */ -}}
{{- define "workbench.checkLocation" -}}
{{- $where := index . 0 -}}{{- $location := toString (index . 1) -}}
{{- if regexMatch "^[A-Za-z][A-Za-z0-9+.-]*://[^/]*@" $location }}{{ fail (printf "%s carries a user or password: a source declares no credential" $where) }}{{ end -}}
{{- if regexMatch "[?#]" $location }}{{ fail (printf "%s carries a query or fragment, as a pre-signed URL does: a source declares no credential" $where) }}{{ end -}}
{{- end -}}

{{- /* Fails the render when a media location is not absolute, walks up (`..`), is not in its normal form (a `.`
segment, a doubled or trailing `/`), carries a credential, or, where it must be local (a `location` that moves media
from its `prefix`), is not a path from `/` or `file:///` (`workbench.source_keys.check_media_location`). */ -}}
{{- define "workbench.checkMediaLocation" -}}
{{- $where := index . 0 -}}{{- $location := toString (index . 1) -}}{{- $local := index . 2 -}}
{{- include "workbench.checkLocation" (list $where $location) -}}
{{- $scheme := regexFind "^[A-Za-z][A-Za-z0-9+.-]*://" $location -}}
{{- $rest := trimPrefix $scheme $location -}}
{{- $path := ternary (regexReplaceAll "^[^/]*" $rest "") $rest (ne $scheme "") -}}
{{- if and (eq $scheme "") (not (hasPrefix "/" $location)) }}{{ fail (printf "%s %q is not absolute: write a path from / or a URI with its scheme" $where $location) }}{{ end -}}
{{- if regexMatch "(^|/)\\.\\.(/|$)" $path }}{{ fail (printf "%s %q walks up a directory (..)" $where $location) }}{{ end -}}
{{- if and (ne $path "/") (regexMatch "//|(^|/)\\.(/|$)|/$" $path) }}{{ fail (printf "%s %q is not normalised" $where $location) }}{{ end -}}
{{- if and $local (or (and (ne $scheme "") (ne $scheme "file://")) (and (eq $scheme "file://") (not (hasPrefix "/" $rest)))) }}{{ fail (printf "%s %q is not a local path: a source's media is moved to a path from / (or file:///)" $where $location) }}{{ end -}}
{{- end -}}

{{- /* Fails the render on a storage option not on the allow-list, or a credential file outside its mount root; a per-base
option (`base_<id>.<key>`) is held to its key's rule. */ -}}
{{- define "workbench.checkStorage" -}}
{{- $keys := index . 0 -}}{{- $where := index . 1 -}}
{{- range $k, $v := index . 2 -}}
{{- $name := regexReplaceAll "^base_[0-9]+\\." $k "" -}}
{{- if has $name $keys.mountedFiles -}}
{{- if or (not (hasPrefix $keys.mountRoot (toString $v))) (contains "/../" (printf "%s/" $v)) }}{{ fail (printf "%s.%s names a credential file outside %s: mount it there" $where $k $keys.mountRoot) }}{{ end -}}
{{- else if not (has $name $keys.storage) -}}
{{- fail (printf "%s.%s is not a storage option a source may declare (no credential is declared; see workbench.source_keys)" $where $k) -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- /* The Sjöbod lakehouse source, as JSON (`{}` when the release reads none). */ -}}
{{- define "workbench.lakehouse" -}}
{{- $found := dict -}}
{{- range .Values.sources }}{{ if eq .kind "sjobod" }}{{ $found = . }}{{ end }}{{ end -}}
{{- toJson $found -}}
{{- end -}}

{{- define "workbench.sourcesEnv" -}}
- { name: WORKBENCH_SOURCES_FILE, value: /etc/workbench/sources/sources.json }
{{- end -}}

{{- define "workbench.sourcesMount" -}}
- { name: sources, mountPath: /etc/workbench/sources, readOnly: true }
{{- range .Values.sources }}
{{- if .claim }}
- { name: {{ printf "source-%s" .name }}, mountPath: {{ printf "/var/lib/workbench/sources/%s" .name }}, readOnly: true }
{{- end }}
{{- end }}
{{- end -}}

{{- define "workbench.sourcesVolume" -}}
- name: sources
  configMap: { name: {{ printf "%s-sources" .Release.Name }} }
{{- range .Values.sources }}
{{- if .claim }}
- name: {{ printf "source-%s" .name }}
  persistentVolumeClaim: { claimName: {{ .claim | quote }}, readOnly: true }
{{- end }}
{{- end }}
{{- end -}}

{{- /* Whether the lakehouse authenticates the services' reads: a Sjöbod source, with `auth.lakehouse.audience` named. */ -}}
{{- define "workbench.lakehouseAuth" -}}{{ $lake := include "workbench.lakehouse" . | fromJson }}{{ if and .Values.auth.enabled $lake.uri .Values.auth.lakehouse.audience }}true{{ end }}{{- end -}}

{{- /* Whether a declared source is the workbench's own to authorize: any but a lakehouse read as the person, read only
by its declared `readers` (`workbench.sources.workbench_decides`). The viewer and search then need the workbench's
store as the annotator does, and with sign-in on a service declaring one refuses to start without it. */ -}}
{{- define "workbench.decidesASource" -}}
{{- range (include "workbench.sources" . | fromJson).sources }}{{ if or (ne .kind "sjobod") (eq .identity "service") }}true{{ end }}{{ end -}}
{{- end -}}

{{- /* The workbench's own OpenFGA store, as the annotator, its model writer, and the viewer and search beside a source the
workbench authorizes (`workbench.decidesASource`) reach it: each presents its pod's projected ServiceAccount token for
the store's audience (`auth.fga.identity`), which the kubelet issues and rotates and the client reads at every request. */ -}}
{{- define "workbench.fgaEnv" -}}
- { name: WORKBENCH_FGA_ENABLED, value: "true" }
- { name: WORKBENCH_FGA_API_URL, value: {{ required "auth.fga.apiUrl: the platform's OpenFGA" .Values.auth.fga.apiUrl | quote }} }
- { name: WORKBENCH_FGA_STORE, value: {{ .Values.auth.fga.store | quote }} }
{{- if .Values.auth.fga.identity.audience }}
- { name: WORKBENCH_FGA_CREDENTIAL_FILE, value: /var/run/secrets/workbench/fga/token }
{{- end }}
{{- end -}}

{{- define "workbench.fgaMount" -}}
{{- if .Values.auth.fga.identity.audience }}
- { name: fga-identity, mountPath: /var/run/secrets/workbench/fga, readOnly: true }
{{- end }}
{{- end -}}

{{- define "workbench.fgaVolume" -}}
{{- with .Values.auth.fga.identity }}
{{- if .audience }}
# The pod's own identity at the workbench's OpenFGA, for that audience alone.
- name: fga-identity
  projected:
    sources:
      - serviceAccountToken: { path: token, audience: {{ .audience | quote }}, expirationSeconds: {{ .expirationSeconds }} }
{{- end }}
{{- end }}
{{- end -}}

{{- /* The URL the browser addresses a service by, which each DPoP proof's `htu` names: the public origin and the
service's route prefix. */ -}}
{{- define "workbench.publicUrl" -}}
{{- $root := index . 0 -}}{{- $prefix := index . 1 -}}
{{- printf "%s%s" (required "auth.oidc.publicOrigin: the origin the browser addresses the workbench by" $root.Values.auth.oidc.publicOrigin | trimSuffix "/") $prefix -}}
{{- end -}}

{{- define "workbench.idpId" -}}
{{- $setting := index . 0 -}}{{- $idp := index . 1 -}}
{{- if or (not (kindIs "string" $idp)) (eq $idp "kubernetes") (hasSuffix "-client" $idp) (not (regexMatch "^[a-z0-9-]+$" $idp)) }}{{ fail (printf "%s=%v is not a person's idp id: lower-case letters, digits and '-', never kubernetes and never ending in -client, which name machines" $setting $idp) }}{{ end -}}
{{- end -}}

{{- /* Sign-in, as every service verifies it: the provider, how its people are named (as the lakehouse names them,
Sjöbod's ADR 0208), and whether a token must come with a DPoP proof. `list root publicUrl`. */ -}}
{{- define "workbench.oidcEnv" -}}
{{- $root := index . 0 -}}{{- $publicUrl := index . 1 -}}
{{- $o := $root.Values.auth.oidc -}}
{{- $issuer := required "auth.oidc.issuer: the provider's issuer, which a token's iss must equal" $o.issuer -}}
{{- $idp := required "auth.oidc.idpId: the idp id the provider's people are principals of" $o.idpId -}}
{{- include "workbench.idpId" (list "auth.oidc.idpId" $idp) -}}
{{- range $connector, $mapped := $o.connectors }}{{ include "workbench.idpId" (list (printf "auth.oidc.connectors.%s" $connector) $mapped) }}{{ end -}}
{{- if and $o.connectors $o.subjectClaims }}{{ fail "auth.oidc.subjectClaims are never read beside auth.oidc.connectors, which name people by Dex's federated_claims" }}{{ end -}}
{{- range $o.providers }}
{{- if and (not (hasPrefix "https://" .issuer)) (not .allow_insecure) }}{{ fail (printf "auth.oidc.providers: %s is not https and is not declared allow_insecure (a development provider only)" .issuer) }}{{ end -}}
{{- if and .lakehouse (eq (.lakehouse.delegation | default "") "forward") $o.dpopRequired }}{{ fail (printf "auth.oidc.providers: %s passes its people's tokens on (forward), which a DPoP-bound token never is: set auth.oidc.dpopRequired=false or exchange" .issuer) }}{{ end -}}
{{- end -}}
- { name: WORKBENCH_AUDIT_ENABLED, value: {{ $root.Values.auth.audit | quote }} }
- { name: WORKBENCH_OIDC_ENABLED, value: "true" }
- { name: WORKBENCH_OIDC_ISSUER, value: {{ $issuer | quote }} }
{{- with $o.discoveryUrl }}
- { name: WORKBENCH_OIDC_DISCOVERY_URL, value: {{ . | quote }} }
{{- end }}
- { name: WORKBENCH_OIDC_AUDIENCE, value: {{ required "auth.oidc.audience: the workbench's own audience" $o.audience | quote }} }
- { name: WORKBENCH_OIDC_IDP_ID, value: {{ $idp | quote }} }
{{- with $o.subjectClaims }}
- { name: WORKBENCH_OIDC_SUBJECT_CLAIMS, value: {{ toJson . | quote }} }
{{- end }}
{{- with $o.connectors }}
- { name: WORKBENCH_OIDC_CONNECTORS, value: {{ toJson . | quote }} }
{{- end }}
{{- with $o.clientMarker }}
- { name: WORKBENCH_OIDC_CLIENT_MARKER, value: {{ toJson . | quote }} }
{{- end }}
{{- with $o.providers }}
- { name: WORKBENCH_OIDC_PROVIDERS, value: {{ toJson . | quote }} }
{{- end }}
- { name: WORKBENCH_OIDC_ALLOW_INSECURE, value: {{ ternary "false" "true" (hasPrefix "https://" $issuer) | quote }} }
- { name: WORKBENCH_DPOP_REQUIRED, value: {{ $o.dpopRequired | quote }} }
- { name: WORKBENCH_PUBLIC_URL, value: {{ $publicUrl | quote }} }
- { name: WORKBENCH_DPOP_WINDOW_SECONDS, value: {{ $o.dpopWindowSeconds | quote }} }
{{- end -}}

{{- /* The app's DPoP mode: the services' own where it is not named. A deployment whose services require a proof makes
the app refuse a provider that offers no DPoP, and never lets it sign in without binding. */ -}}
{{- define "workbench.appDpop" -}}
{{- $mode := .Values.app.oidc.dpop | default (ternary "required" "offered" .Values.auth.oidc.dpopRequired) -}}
{{- if not (has $mode (list "required" "offered" "off")) }}{{ fail (printf "app.oidc.dpop=%v: required, offered or off" $mode) }}{{ end -}}
{{- if and .Values.auth.oidc.dpopRequired (ne $mode "required") }}{{ fail (printf "app.oidc.dpop=%s beside auth.oidc.dpopRequired: the services refuse every token without its proof, so the app must require DPoP" $mode) }}{{ end -}}
{{- $mode -}}
{{- end -}}

{{- /* Whether a service reads or writes the lakehouse as itself, on its pod's own token: the annotator (a publish), the
viewer (a signed media link's cell), and any service where the lakehouse source is read as the workbench. `list root
service`. */ -}}
{{- define "workbench.lakehouseAsItself" -}}
{{- $root := index . 0 -}}{{- $service := index . 1 -}}
{{- if include "workbench.lakehouseAuth" $root -}}
{{- $lake := include "workbench.lakehouse" $root | fromJson -}}
{{- if or (has $service (list "annotator" "viewer")) (eq ($lake.identity | default "person") "service") }}true{{ end -}}
{{- end -}}
{{- end -}}

{{- /* How a person's read reaches the lakehouse (exchanged by the workbench's client at the issuer, or passed on), and the
service's own identity there, its pod's projected token (`auth.lakehouse.identity`). `list root service`. */ -}}
{{- define "workbench.lakehouseEnv" -}}
{{- $root := index . 0 -}}{{- $service := index . 1 -}}
{{- $l := $root.Values.auth.lakehouse -}}
{{- if not (has $l.delegation (list "exchange" "forward")) }}{{ fail (printf "auth.lakehouse.delegation=%v: exchange (the provider exchanges its own tokens, RFC 8693) or forward (the person's token already names the lakehouse's audience)" $l.delegation) }}{{ end -}}
{{- if and (eq $l.delegation "forward") $root.Values.auth.oidc.dpopRequired }}{{ fail "auth.lakehouse.delegation=forward passes the person's token on, which a DPoP-bound token never is: set auth.oidc.dpopRequired=false for a provider that binds no token, or exchange" }}{{ end -}}
- { name: WORKBENCH_LAKEHOUSE_AUDIENCE, value: {{ required "auth.lakehouse.audience: the lakehouse's audience" $l.audience | quote }} }
- { name: WORKBENCH_LAKEHOUSE_DELEGATION, value: {{ $l.delegation | quote }} }
{{- if eq $l.delegation "exchange" }}
- { name: WORKBENCH_OIDC_CLIENT_ID, value: {{ required "auth.oidc.client.id: the workbench's confidential client, which exchanges a person's token at the issuer" $root.Values.auth.oidc.client.id | quote }} }
- { name: WORKBENCH_OIDC_CLIENT_SECRET_FILE, value: /var/run/secrets/workbench/oidc-client/client-secret }
{{- end }}
{{- if include "workbench.lakehouseAsItself" (list $root $service) }}
- { name: WORKBENCH_LAKEHOUSE_TOKEN_FILE, value: /var/run/secrets/workbench/lakehouse/token }
{{- end }}
{{- end -}}

{{- define "workbench.lakehouseMount" -}}
{{- $root := index . 0 -}}{{- $service := index . 1 -}}
{{- if include "workbench.lakehouseAuth" $root }}
{{- if eq $root.Values.auth.lakehouse.delegation "exchange" }}
- { name: oidc-client, mountPath: /var/run/secrets/workbench/oidc-client, readOnly: true }
{{- end }}
{{- if include "workbench.lakehouseAsItself" (list $root $service) }}
- { name: lakehouse-identity, mountPath: /var/run/secrets/workbench/lakehouse, readOnly: true }
{{- end }}
{{- end }}
{{- end -}}

{{- define "workbench.lakehouseVolume" -}}
{{- $root := index . 0 -}}{{- $service := index . 1 -}}
{{- if include "workbench.lakehouseAuth" $root }}
{{- if eq $root.Values.auth.lakehouse.delegation "exchange" }}
# The exchange client's secret alone, which the issuer requires and rotates (docs/DEPLOY.md § Credentials).
- name: oidc-client
  secret:
    secretName: {{ required "auth.oidc.client.secret.name: the Secret holding the exchange client's secret" $root.Values.auth.oidc.client.secret.name }}
    items: [{ key: {{ $root.Values.auth.oidc.client.secret.key }}, path: client-secret }]
{{- end }}
{{- if include "workbench.lakehouseAsItself" (list $root $service) }}
{{- with $root.Values.auth.lakehouse.identity }}
# The pod's own identity at the lakehouse, for that audience alone.
- name: lakehouse-identity
  projected:
    sources:
      - serviceAccountToken: { path: token, audience: {{ required "auth.lakehouse.identity.audience: the audience the lakehouse verifies a pod's token for" .audience | quote }}, expirationSeconds: {{ .expirationSeconds }} }
{{- end }}
{{- end }}
{{- end }}
{{- end -}}

{{- define "annotator.authEnv" -}}
{{ include "workbench.oidcEnv" (list . (include "workbench.publicUrl" (list . .Values.route.prefix))) }}
{{- if include "workbench.lakehouseAuth" . }}
{{ include "workbench.lakehouseEnv" (list . "annotator") }}
{{- end }}
{{ include "workbench.fgaEnv" . }}
{{- end -}}

{{- /* The platform's secret store, as a pod logs in to it: its address, the auth mount, the pod's own role there
(`secretStore.roles.<service>`), and the pod's projected ServiceAccount token for the store's audience, read at each
login. Called with (list $ "<service>"). */ -}}
{{- define "workbench.secretStoreEnv" -}}
{{- $ := index . 0 }}{{- $service := index . 1 }}{{- $s := $.Values.secretStore }}
- { name: WORKBENCH_SECRET_STORE_ADDR, value: {{ required "secretStore.address: the platform's secret store (OpenBao), which issues each pod's database login and signs the media links" $s.address | quote }} }
- { name: WORKBENCH_SECRET_STORE_ROLE, value: {{ required (printf "secretStore.roles.%s: the store's login role bound to this pod's ServiceAccount" $service) (index $s.roles $service) | quote }} }
- { name: WORKBENCH_SECRET_STORE_AUTH_MOUNT, value: {{ $s.authMount | quote }} }
- { name: WORKBENCH_SECRET_STORE_TOKEN_FILE, value: /var/run/secrets/workbench/secret-store/token }
{{- if $s.ca.name }}
- { name: WORKBENCH_SECRET_STORE_CA_FILE, value: /var/run/secrets/workbench/secret-store-ca/ca.crt }
{{- end }}
{{- end -}}

{{- /*
Where a service records the DPoP proofs it accepts, so one is accepted once across every replica of every service
(`workbench.governed.proof_records`): the annotator's database, as the service's own recorder role
(`state.proofRecorders.<service>`), on a login the secret store issues it, verified against the CA at `$ca`. Rendered
whenever authentication is on: a replica that kept the record in its own memory would accept a proof another replica
had already accepted.
*/ -}}
{{- define "workbench.proofsEnv" -}}
{{- $ := index . 0 }}{{- $service := index . 1 }}{{- $ca := index . 2 }}
- { name: WORKBENCH_PROOFS_HOST, value: {{ required "state.host: the PostgreSQL the annotator keeps its state on, which the platform provides" $.Values.state.host | quote }} }
- { name: WORKBENCH_PROOFS_PORT, value: {{ $.Values.state.port | quote }} }
- { name: WORKBENCH_PROOFS_DATABASE, value: {{ $.Values.state.database | quote }} }
- { name: WORKBENCH_PROOFS_LOGINS, value: {{ printf "%s/creds/%s" $.Values.secretStore.database (required (printf "secretStore.logins.proofRecorders.%s: the store's database role that issues %s's logins to record DPoP proofs" $service $service) (index $.Values.secretStore.logins.proofRecorders $service)) | quote }} }
- { name: WORKBENCH_PROOFS_ROLE, value: {{ required (printf "state.proofRecorders.%s: the base role %s records the DPoP proofs it accepts as, which the platform makes" $service $service) (index $.Values.state.proofRecorders $service) | quote }} }
- { name: WORKBENCH_PROOFS_SSLMODE, value: "verify-full" }
- { name: WORKBENCH_PROOFS_CA_FILE, value: {{ $ca | quote }} }
{{- end -}}

{{- define "workbench.secretStoreMount" -}}
- { name: secret-store-identity, mountPath: /var/run/secrets/workbench/secret-store, readOnly: true }
{{- if .Values.secretStore.ca.name }}
- { name: secret-store-ca, mountPath: /var/run/secrets/workbench/secret-store-ca, readOnly: true }
{{- end }}
{{- end -}}

{{- define "workbench.secretStoreVolume" -}}
{{- with .Values.secretStore }}
# The pod's own identity at the secret store, for that audience alone: the only credential it logs in with.
- name: secret-store-identity
  projected:
    sources:
      - serviceAccountToken: { path: token, audience: {{ required "secretStore.audience: the audience the store's login role accepts" .audience | quote }}, expirationSeconds: {{ .expirationSeconds }} }
{{- if .ca.name }}
# The certificate authority the store's certificate is verified against, alone (no credential).
- name: secret-store-ca
  configMap:
    name: {{ .ca.name }}
    items: [{ key: {{ .ca.key }}, path: ca.crt }]
{{- end }}
{{- end }}
{{- end -}}

{{- /* A service's availability (`availability`, and the service's own `replicas` and `autoscaling`): its Deployment's
replica count, rendered only while no autoscaler owns it (a count in the Deployment would reset the autoscaler's at every
upgrade). Called with the service's values. */ -}}
{{- define "workbench.replicas" -}}
{{- if not .autoscaling.enabled }}
replicas: {{ .replicas }}
{{- end }}
{{- end -}}

{{- /* The spread a service's pods are scheduled by: across `availability.spread.topologyKey`, counted per revision
(`pod-template-hash`), so a rollout's new pods spread among themselves rather than against the ones they replace. Called
with (list $ <the pods' selector>). */ -}}
{{- define "workbench.spread" -}}
{{- $s := (index . 0).Values.availability.spread -}}
topologySpreadConstraints:
  - maxSkew: {{ $s.maxSkew }}
    topologyKey: {{ $s.topologyKey }}
    whenUnsatisfiable: {{ $s.whenUnsatisfiable }}
    labelSelector:
      matchLabels:
        {{- toYaml (index . 1) | nindent 8 }}
    matchLabelKeys: [pod-template-hash]
{{- end -}}

{{- /* A service's PodDisruptionBudget and, where it is on, its HorizontalPodAutoscaler. Called with (list $ <the
Deployment's name> <the pods' selector> <the service's values> <where they lie in the values, `media.search.` or
empty, for a refusal>). */ -}}
{{- define "workbench.availability" -}}
{{- $ := index . 0 }}{{- $name := index . 1 }}{{- $selector := index . 2 }}{{- $v := index . 3 }}{{- $path := index . 4 -}}
{{- $a := $v.autoscaling -}}
{{- if and $a.enabled (lt (int $a.maxReplicas) (int $v.replicas)) }}{{ fail (printf "%sautoscaling.maxReplicas (%d) is below %sreplicas (%d)" $path (int $a.maxReplicas) $path (int $v.replicas)) }}{{ end }}
---
# A voluntary disruption (a node drain, a cluster upgrade) takes at most this many of the service's pods at once; a pod
# that is not ready may always be evicted, so a crash-looping one never holds a drain up.
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: {{ $name }}
  labels:
    {{- toYaml $selector | nindent 4 }}
spec:
  maxUnavailable: {{ $.Values.availability.maxUnavailable }}
  unhealthyPodEvictionPolicy: AlwaysAllow
  selector:
    matchLabels:
      {{- toYaml $selector | nindent 6 }}
{{- if $a.enabled }}
---
# Scaled on CPU alone: a pod's memory is one budget its caches fill by design (`workbench.media.memory`), so it says
# nothing of load.
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: {{ $name }}
  labels:
    {{- toYaml $selector | nindent 4 }}
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: {{ $name }}
  minReplicas: {{ $v.replicas }}
  maxReplicas: {{ $a.maxReplicas }}
  metrics:
    - type: Resource
      resource:
        name: cpu
        target:
          type: Utilization
          averageUtilization: {{ $a.cpuUtilization }}
{{- end }}
{{- end -}}
