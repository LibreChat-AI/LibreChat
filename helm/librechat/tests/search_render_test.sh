#!/usr/bin/env bash
# Regression test for default SEARCH environment rendering with bundled Meilisearch.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CHART_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${CHART_DIR}/../.." && pwd)"
TEST_DIR="$(mktemp -d -t librechat-search-chart.XXXXXX)"
trap 'rm -rf "${TEST_DIR}"' EXIT

command -v helm >/dev/null || { echo 'FAIL: helm not on PATH' >&2; exit 1; }
mkdir -p "${TEST_DIR}/chart/templates"
awk '/^dependencies:/{ exit } { print }' "${CHART_DIR}/Chart.yaml" > "${TEST_DIR}/chart/Chart.yaml"
cp "${CHART_DIR}/values.yaml" "${TEST_DIR}/chart/values.yaml"
for template in _helpers.tpl deployment.yaml configmap.yaml configmap-env.yaml; do
  cp "${CHART_DIR}/templates/${template}" "${TEST_DIR}/chart/templates/${template}"
done
cat > "${TEST_DIR}/chart/templates/_subchart_stubs.tpl" <<'TPL'
{{- define "meilisearch.fullname" -}}librechat-meilisearch{{- end -}}
{{- define "mongodb.secretName" -}}librechat-mongodb{{- end -}}
{{- define "mongodb.service.nameOverride" -}}librechat-mongodb{{- end -}}
TPL

render() {
  helm template librechat "${TEST_DIR}/chart" \
    --set mongodb.enabled=false \
    --set redis.enabled=false \
    --set librechat-rag-api.enabled=false "$@"
}

render > "${TEST_DIR}/default.yaml"
render --set meilisearch.enabled=false > "${TEST_DIR}/disabled.yaml"
render --set meilisearch.enabled=false --set-string librechat.configEnv.SEARCH=true > "${TEST_DIR}/external.yaml"
render --set-string librechat.configEnv.SEARCH=false > "${TEST_DIR}/override-false.yaml"
render --set-string librechat.configEnv.SEARCH="" > "${TEST_DIR}/override-empty.yaml"
render --set-string librechat.configEnv.SEARCH=true > "${TEST_DIR}/override-true.yaml"

cat > "${TEST_DIR}/global-env-values.yaml" <<'YAML'
global:
  librechat:
    env:
      - name: SEARCH
        value: "false"
YAML
render -f "${TEST_DIR}/global-env-values.yaml" > "${TEST_DIR}/global-env.yaml"

NODE_PATH="${REPO_ROOT}/node_modules${NODE_PATH:+:${NODE_PATH}}" TEST_DIR="${TEST_DIR}" node <<'NODE'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');

const docs = (name) =>
  yaml.loadAll(fs.readFileSync(path.join(process.env.TEST_DIR, name), 'utf8')).filter(Boolean);
const configMap = (items) =>
  items.find((doc) => doc.kind === 'ConfigMap' && doc.metadata.name.endsWith('-configenv'));
const container = (items) =>
  items.find((doc) => doc.kind === 'Deployment').spec.template.spec.containers[0];

const defaults = configMap(docs('default.yaml'));
assert.equal(defaults.data.SEARCH, 'true');
assert.equal(
  defaults.data.MEILI_HOST,
  'http://librechat-meilisearch.default.svc.cluster.local:7700',
);

const disabled = configMap(docs('disabled.yaml'));
assert.equal(Object.hasOwn(disabled.data ?? {}, 'SEARCH'), false);
assert.equal(Object.hasOwn(disabled.data ?? {}, 'MEILI_HOST'), false);

const external = configMap(docs('external.yaml'));
assert.equal(external.data.SEARCH, 'true');
assert.equal(Object.hasOwn(external.data, 'MEILI_HOST'), false);

const overrideFalse = configMap(docs('override-false.yaml'));
assert.equal(overrideFalse.data.SEARCH, 'false');

const overrideEmpty = configMap(docs('override-empty.yaml'));
assert.equal(overrideEmpty.data.SEARCH, '');

const overrideTrue = configMap(docs('override-true.yaml'));
assert.equal(overrideTrue.data.SEARCH, 'true');

const globalEnvDocs = docs('global-env.yaml');
const globalEnvConfig = configMap(globalEnvDocs);
assert.equal(Object.hasOwn(globalEnvConfig.data ?? {}, 'SEARCH'), false);
assert.deepEqual(
  container(globalEnvDocs).env.find((entry) => entry.name === 'SEARCH'),
  { name: 'SEARCH', value: 'false' },
);

console.log('PASS: SEARCH defaults to "true" with bundled Meilisearch and respects overrides');
NODE
