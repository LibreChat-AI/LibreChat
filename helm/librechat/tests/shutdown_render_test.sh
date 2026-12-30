#!/usr/bin/env bash
# Regression test for terminationGracePeriodSeconds on the LibreChat Deployment and its notes warning.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CHART_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${CHART_DIR}/../.." && pwd)"
TEST_DIR="$(mktemp -d -t librechat-shutdown-chart.XXXXXX)"
trap 'rm -rf "${TEST_DIR}"' EXIT

command -v helm >/dev/null || { echo 'FAIL: helm not on PATH' >&2; exit 1; }
mkdir -p "${TEST_DIR}/chart/templates"
awk '/^dependencies:/{ exit } { print }' "${CHART_DIR}/Chart.yaml" > "${TEST_DIR}/chart/Chart.yaml"
cp "${CHART_DIR}/values.yaml" "${TEST_DIR}/chart/values.yaml"
for template in _helpers.tpl configmap-env.yaml deployment.yaml; do
  cp "${CHART_DIR}/templates/${template}" "${TEST_DIR}/chart/templates/${template}"
done
# Helm prints the notes only for an install, which wants a cluster. As a template they need none.
{
  printf 'notes: |\n{{- define "notes" }}\n'
  cat "${CHART_DIR}/templates/NOTES.txt"
  printf '{{ end }}{{ include "notes" . | nindent 2 }}\n'
} > "${TEST_DIR}/chart/templates/notes.yaml"

render() {
  helm template librechat "${TEST_DIR}/chart" \
    --set mongodb.enabled=false \
    --set meilisearch.enabled=false \
    --set redis.enabled=false \
    --set librechat-rag-api.enabled=false "$@"
}

notes() {
  render --show-only templates/notes.yaml "$@"
}

render > "${TEST_DIR}/default.yaml"
render --set terminationGracePeriodSeconds=null > "${TEST_DIR}/unset.yaml"
render --set terminationGracePeriodSeconds=0 > "${TEST_DIR}/zero.yaml"
render --set terminationGracePeriodSeconds=120 > "${TEST_DIR}/custom.yaml"
notes > "${TEST_DIR}/notes-default.txt"
notes --set terminationGracePeriodSeconds=null > "${TEST_DIR}/notes-unset.txt"
notes --set terminationGracePeriodSeconds=60 > "${TEST_DIR}/notes-low.txt"

NODE_PATH="${REPO_ROOT}/node_modules${NODE_PATH:+:${NODE_PATH}}" TEST_DIR="${TEST_DIR}" node <<'NODE'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');

const read = (name) => fs.readFileSync(path.join(process.env.TEST_DIR, name), 'utf8');
const pod = (name) => {
  const deployment = yaml.loadAll(read(name)).find((doc) => doc?.kind === 'Deployment');
  assert.ok(deployment, `missing Deployment in ${name}`);
  return deployment.spec.template.spec;
};

assert.equal(pod('default.yaml').terminationGracePeriodSeconds, 75);
assert.equal(Object.hasOwn(pod('unset.yaml'), 'terminationGracePeriodSeconds'), false);
assert.equal(pod('zero.yaml').terminationGracePeriodSeconds, 0);
assert.equal(pod('custom.yaml').terminationGracePeriodSeconds, 120);

const warning = 'WARNING: terminationGracePeriodSeconds is';
assert.equal(read('notes-default.txt').includes(warning), false);
assert.match(read('notes-unset.txt'), /terminationGracePeriodSeconds is unset \(Kubernetes default 30\)/);
assert.match(read('notes-low.txt'), /terminationGracePeriodSeconds is 60, which does not exceed/);
console.log('PASS: shutdown grace renders');
NODE
