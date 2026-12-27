#!/usr/bin/env bash
# The install notes mention TRUST_PROXY while the ingress is enabled and the values do not set it.
set -euo pipefail

CHART_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEST_DIR="$(mktemp -d -t librechat-proxy-chart.XXXXXX)"
trap 'rm -rf "${TEST_DIR}"' EXIT

command -v helm >/dev/null || { echo 'FAIL: helm not on PATH' >&2; exit 1; }
mkdir -p "${TEST_DIR}/chart/templates"
awk '/^dependencies:/{ exit } { print }' "${CHART_DIR}/Chart.yaml" > "${TEST_DIR}/chart/Chart.yaml"
cp "${CHART_DIR}/values.yaml" "${TEST_DIR}/chart/values.yaml"
for template in _helpers.tpl configmap-env.yaml NOTES.txt; do
  cp "${CHART_DIR}/templates/${template}" "${TEST_DIR}/chart/templates/${template}"
done

check() {
  local expected=$1 notes
  shift
  notes="$(helm install librechat "${TEST_DIR}/chart" --dry-run=client \
    --set mongodb.enabled=false \
    --set meilisearch.enabled=false \
    --set redis.enabled=false \
    --set librechat-rag-api.enabled=false "$@")"
  local actual=no
  if [[ "${notes}" == *'do not set TRUST_PROXY'* ]]; then actual=yes; fi
  if [[ "${actual}" != "${expected}" ]]; then
    echo "FAIL: note printed: ${actual}, expected: ${expected} ($*)" >&2
    exit 1
  fi
}

check yes
check no --set ingress.enabled=false
check no --set-string librechat.configEnv.TRUST_PROXY=1
check no --set-string librechat.configEnv.TRUST_PROXY=0
check no --set 'global.librechat.env[0].name=TRUST_PROXY' --set-string 'global.librechat.env[0].value=1'
echo 'PASS: proxy note renders'
