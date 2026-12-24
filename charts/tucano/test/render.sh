#!/usr/bin/env bash
# Renders the chart with fictional values (minimal.yaml, full.yaml) and checks what it must render
# and what it must refuse. Needs helm; touches no cluster. Run from anywhere:
#   charts/tucano/test/render.sh
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
chart=$(dirname "$here")
failures=0
fail() { echo "FAIL: $1"; failures=$((failures + 1)); }
ok() { echo "ok: $1"; }

render() { helm template t "$chart" "$@" 2>&1; }
# Each line, leading spaces dropped, so a check reads like the YAML it looks for.
# grep -q stops at the first match, and under pipefail whatever still writes to it then fails the check. So it
# always reads from a here-string, never from a pipe.
has() { local lines; lines=$(sed 's/^ *//' <<<"$1"); grep -Fxq -- "$2" <<<"$lines"; }
count() { printf '%s\n' "$1" | sed 's/^ *//' | grep -Fxc -- "$2" || true; }

helm lint "$chart" -f "$here/minimal.yaml" >/dev/null && ok "lint minimal" || fail "lint minimal"
helm lint "$chart" -f "$here/full.yaml" >/dev/null && ok "lint full" || fail "lint full"

# --- What the minimal values render.
out=$(render -f "$here/minimal.yaml") || { echo "$out"; fail "minimal render"; out=""; }
expect() { if has "$out" "$1"; then ok "$2"; else fail "$2 (missing: $1)"; fi; }
refute() { if grep -Fq -- "$1" <<<"$out"; then fail "$2 (found: $1)"; else ok "$2"; fi; }
version=$(sed -n 's/^appVersion: "\(.*\)"$/\1/p' "$chart/Chart.yaml")
expect "image: registry.example.com/tucano:$version" "image tag defaults to appVersion"
expect "replicas: 1" "one replica"
expect "- name: TUCANO_DATABASE_URL" "database URL in the env"
expect "name: example-database" "database URL from the existing Secret"
expect "key: url" "database URL from its key"
refute "TUCANO_DATABASE_MIGRATION_URL" "no migration URL unless asked"
refute "TUCANO_OPENAI_API_KEY" "no OpenAI key unless asked"
refute "TUCANO_TOKEN:" "no token in the ConfigMap"
refute "name: TUCANO_TOKEN" "no token in the env"
refute "kind: Secret" "the chart makes no Secret"
refute "postgres://" "no database URL in the render"
refute "otel" "no OpenTelemetry pieces"
expect 'TUCANO_INSTALLATION_ID: "example-1"' "installation id in the ConfigMap"
expect 'TUCANO_DATA: "/state"' "data directory at /state"
expect 'TUCANO_REVOCATIONS: "/revocations"' "registry at /revocations"
expect 'TUCANO_HOST: "0.0.0.0"' "listens on every address"
expect 'TUCANO_PORT: "7337"' "port 7337"
expect "mountPath: /state" "state volume mounted"
expect "mountPath: /revocations" "revocations volume mounted"
[ "$(count "$out" "- metadata:")" = 2 ] && ok "two volume claims" || fail "two volume claims"
expect "name: state" "state claim"
expect "name: revocations" "revocations claim"
expect "enableServiceLinks: false" "no service links in the env"
expect "tcpSocket:" "startup and liveness on the port"
grep -Fq "/readyz',{method:'HEAD'}" <<<"$out" && ok "readiness is HEAD /readyz" || fail "readiness is HEAD /readyz"
grep -Fq "r.status===204" <<<"$out" && ok "readiness wants 204" || fail "readiness wants 204"
expect "port: http" "probes on the named port"

# The connection test: anonymous GETs, no Secret, no token.
test_pod=$(printf '%s\n' "$out" | awk '/^# Source: tucano\/templates\/tests\/test-connection.yaml/{p=1;next} /^# Source:/{p=0} p')
[ -n "$test_pod" ] || fail "connection test rendered"
grep -Fq 'secretKeyRef' <<<"$test_pod" && fail "connection test reads a Secret" || ok "connection test reads no Secret"
grep -Eq 'TUCANO_TOKEN|token=' <<<"$test_pod" && fail "connection test sends a token" || ok "connection test sends no token"
grep -Fq '"$BASE/"' <<<"$test_pod" && ok "connection test GETs /" || fail "connection test GETs /"
grep -Fq '= "401"' <<<"$test_pod" && ok "connection test wants 401" || fail "connection test wants 401"
rbac=$(printf '%s\n' "$out" | awk '/^# Source: tucano\/templates\/tests\/test-rbac.yaml/{p=1;next} /^# Source:/{p=0} p')
grep -Fq '"secrets"' <<<"$rbac" && fail "test Role reads Secrets" || ok "test Role reads no Secret"

# --- What the full values render.
out=$(render -f "$here/full.yaml") || { echo "$out"; fail "full render"; out=""; }
expect "image: registry.example.com/tucano:9.9.9" "image tag override"
expect "- name: TUCANO_DATABASE_MIGRATION_URL" "migration URL when asked"
expect "key: migration-url" "migration URL from its key"
expect "- name: TUCANO_OPENAI_API_KEY" "OpenAI key when asked"
expect "name: example-openai" "OpenAI key from its Secret"
expect 'TUCANO_OPENAI_MODEL: "example-model"' "OpenAI model"
expect 'TUCANO_INSTALLATION_NAME: "Example"' "installation name"
expect 'TUCANO_URL: "https://tucano.example.com"' "public URL"
expect 'TUCANO_TRUST_PROXY: "1"' "trust proxy"
expect 'TUCANO_PROXY_ELSEWHERE: "1"' "a proxy outside the pod"
expect 'TUCANO_CONNECTOR_INTERNAL_ORIGINS: "https://mcp.example.internal:8443"' "internal connectors"
expect 'TUCANO_AI_PROCESSES: "4"' "calls to subscriptions"
expect 'TUCANO_AI_PROCESS_MEMORY: "512"' "their memory"
expect "kind: HTTPRoute" "HTTPRoute"
expect 'storage: "2Gi"' "state size"
expect 'storage: "512Mi"' "revocations size"
expect 'storageClassName: "example-class"' "storage class"

# --- What the chart must refuse.
refuse() {
  local why=$1; shift
  if out=$(render "$@"); then fail "refuses $why (it rendered)"; else ok "refuses $why: $(printf '%s\n' "$out" | grep -m1 -i 'error' | cut -c1-160)"; fi
}
min=(-f "$here/minimal.yaml")
refuse "no image repository" "${min[@]}" --set image.repository=
refuse "no installation id" "${min[@]}" --set installation.id=
refuse "an installation id with an underscore" "${min[@]}" --set installation.id=example_1
refuse "an installation id over 64 characters" "${min[@]}" --set installation.id=$(printf 'a%.0s' $(seq 65))
refuse "no database Secret" "${min[@]}" --set database.existingSecret=
refuse "two replicas" "${min[@]}" --set replicaCount=2
refuse "TUCANO_TOKEN in config" "${min[@]}" --set config.TUCANO_TOKEN=x
refuse "a database URL in config" "${min[@]}" --set config.TUCANO_DATABASE_URL=postgres://example
refuse "a migration URL in config" "${min[@]}" --set config.TUCANO_DATABASE_MIGRATION_URL=postgres://example
refuse "an OpenAI key in config" "${min[@]}" --set config.TUCANO_OPENAI_API_KEY=x
refuse "TUCANO_REVOCATIONS in config" "${min[@]}" --set config.TUCANO_REVOCATIONS=/state/r
refuse "TUCANO_DATA in config" "${min[@]}" --set config.TUCANO_DATA=/data
refuse "the SQLite chart's auth.token" "${min[@]}" --set auth.token=x
refuse "the SQLite chart's otel" "${min[@]}" --set otel.endpoint=http://collector.example:4318
refuse "a trust proxy that is not 0 or 1" "${min[@]}" --set-string config.TUCANO_TRUST_PROXY=yes
refuse "a proxy elsewhere that is not 0 or 1" "${min[@]}" --set-string config.TUCANO_PROXY_ELSEWHERE=yes
refuse "too many calls to subscriptions" "${min[@]}" --set-string config.TUCANO_AI_PROCESSES=33
refuse "an internal connector with a path" "${min[@]}" --set-string config.TUCANO_CONNECTOR_INTERNAL_ORIGINS=https://mcp.example.internal/mcp
refuse "a gateway without parentRefs" "${min[@]}" --set gateway.enabled=true

if [ "$failures" -gt 0 ]; then echo "$failures check(s) failed"; exit 1; fi
echo "all checks passed"
