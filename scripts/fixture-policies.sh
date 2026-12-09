#!/usr/bin/env bash
# The development OpenFGA's network policies, rendered and read back: one admitting only the workbench's pods to the
# server's HTTP API (never gRPC, 8081, nor metrics, 2112), and one admitting only the server and the workbench's derive to its issuer mirror.
#
#   bash scripts/fixture-policies.sh        # from the repository root; needs helm
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

policies="$(helm template workbench-openfga deploy/fixtures/openfga/chart -n workbench --set mirror.image.tag=dev \
  --show-only templates/network-policy.yaml)"
count="$(grep -c '^kind: NetworkPolicy$' <<<"$policies")"
if [ "$count" != 2 ] \
  || ! grep -qF -- '- { protocol: TCP, port: 8080 }' <<<"$policies" \
  || ! grep -qF -- 'values: ["annotator","viewer","search"]' <<<"$policies" \
  || ! grep -qF -- 'values: ["derive"]' <<<"$policies" \
  || grep -qE -- 'port: (8081|2112) ' <<<"$policies"; then
  echo "the OpenFGA fixture renders no policy admitting only the workbench's pods to its HTTP API, and only OpenFGA and derive to its mirror" >&2
  exit 1
fi
echo "the OpenFGA fixture's policies admit only the workbench's pods to its HTTP API, and only OpenFGA and derive to its mirror"
