#!/usr/bin/env bash
# Compare --reuse-values with the same overrides on top of current defaults.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT

compare() {
  local chart=$1
  shift
  local args=(template fixture "$fixture/$chart" --is-upgrade -f "$fixture/$chart.yaml" "$@")
  cp "helm/$chart/values.yaml" "$fixture/$chart/values.yaml"
  helm "${args[@]}" > "$fixture/expected"
  : > "$fixture/$chart/values.yaml"
  helm "${args[@]}" > "$fixture/reused"
  diff -u "$fixture/expected" "$fixture/reused"
}

for chart in librechat librechat-rag-api; do
  mkdir "$fixture/$chart"
  cp -R "helm/$chart/templates" "$fixture/$chart/"
  sed '/^dependencies:/,$d' "helm/$chart/Chart.yaml" > "$fixture/$chart/Chart.yaml"
  git show "v0.8.9:helm/$chart/values.yaml" > "$fixture/$chart.yaml"
done

web=(librechat --set mongodb.enabled=false,redis.enabled=false,meilisearch.enabled=false,librechat-rag-api.enabled=false)
compare "${web[@]}"
grep -q 'terminationGracePeriodSeconds: 75' "$fixture/reused"
host=("${web[@]}" --set librechat.existingConfigYaml=config,librechat.imageVolume.enabled=false
  --set agentHost.enabled=true,agentHost.existingSecretName=runs,agentHost.tokenSecret.name=token)
compare "${host[@]}"
grep -q 'port: 443$' "$fixture/reused"
compare "${host[@]}" --set agentHost.networkPolicy.publicPorts=null,agentHost.serviceAccount.create=false \
  --set agentHost.startupProbe.httpGet=null,agentHost.startupProbe.tcpSocket.port=http
if grep -q 'port: 443$' "$fixture/reused"; then
  echo 'Expected no public egress' >&2
  exit 1
fi

compare "${web[@]}" --set mcpPrograms.enabled=true,mcpPrograms.tokenSecret.name=token
grep -q 'name: fixture-librechat-mcp-programs$' "$fixture/reused"

compare librechat-rag-api --set postgresql.enabled=false,global.librechat.existingSecretName=dummy
compare librechat-rag-api --set postgresql.enabled=false,global.librechat.existingSecretName=dummy,serviceAccount.create=true
