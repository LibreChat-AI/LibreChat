#!/usr/bin/env bash
# Regression test for ServiceAccount and serviceAccountName rendering in librechat-rag-api.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CHART_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${CHART_DIR}/../.." && pwd)"
TEST_DIR="$(mktemp -d -t librechat-rag-sa-chart.XXXXXX)"
trap 'rm -rf "${TEST_DIR}"' EXIT

command -v helm >/dev/null || { echo 'FAIL: helm not on PATH' >&2; exit 1; }

# 1. Standalone librechat-rag-api subchart fixture (without fetching external postgresql subchart)
mkdir -p "${TEST_DIR}/rag-chart/templates"
awk '/^dependencies:/{ exit } { print }' "${CHART_DIR}/Chart.yaml" > "${TEST_DIR}/rag-chart/Chart.yaml"
cp "${CHART_DIR}/values.yaml" "${TEST_DIR}/rag-chart/values.yaml"
for template in _helpers.tpl configmap.yaml rag-deployment.yaml service.yaml serviceaccount.yaml vectordb-secret.yaml; do
  cp "${CHART_DIR}/templates/${template}" "${TEST_DIR}/rag-chart/templates/${template}"
done

render_rag() {
  helm template my-release "${TEST_DIR}/rag-chart" \
    --set postgresql.enabled=false \
    --set-string global.librechat.existingSecretName=dummy "$@"
}

render_rag > "${TEST_DIR}/default.yaml"
render_rag --set-string serviceAccount.name=existing-sa > "${TEST_DIR}/existing-sa.yaml"
render_rag --set serviceAccount.create=true > "${TEST_DIR}/created-default-name.yaml"
render_rag --set serviceAccount.create=true --set-string serviceAccount.name=custom-sa > "${TEST_DIR}/created-custom-name.yaml"
render_rag --set serviceAccount.create=true --set serviceAccount.automount=false > "${TEST_DIR}/automount-false.yaml"
render_rag --set serviceAccount.create=true --set-string fullnameOverride=custom-rag > "${TEST_DIR}/fullname-override.yaml"
render_rag --set serviceAccount.create=true --set-string "serviceAccount.annotations.eks\\.amazonaws\\.com/role-arn=arn:aws:iam::111122223333:role/rag-api" > "${TEST_DIR}/annotations.yaml"
render_rag --set-string serviceAccount.name=12345 > "${TEST_DIR}/numeric-name.yaml"

# 2. Umbrella librechat chart fixture embedding the local librechat-rag-api subchart
UMBRELLA_DIR="${REPO_ROOT}/helm/librechat"
mkdir -p "${TEST_DIR}/umbrella/templates" "${TEST_DIR}/umbrella/charts"
awk '/^dependencies:/{ exit } { print }' "${UMBRELLA_DIR}/Chart.yaml" > "${TEST_DIR}/umbrella/Chart.yaml"
cp "${UMBRELLA_DIR}/values.yaml" "${TEST_DIR}/umbrella/values.yaml"
for template in _helpers.tpl deployment.yaml configmap.yaml configmap-env.yaml service.yaml serviceaccount.yaml; do
  cp "${UMBRELLA_DIR}/templates/${template}" "${TEST_DIR}/umbrella/templates/${template}"
done
cp -R "${TEST_DIR}/rag-chart" "${TEST_DIR}/umbrella/charts/librechat-rag-api"

render_umbrella() {
  helm template umbrella-rel "${TEST_DIR}/umbrella" \
    --set mongodb.enabled=false \
    --set meilisearch.enabled=false \
    --set redis.enabled=false \
    --set librechat-rag-api.enabled=true \
    --set librechat-rag-api.postgresql.enabled=false \
    --set-string librechat.configEnv.MONGO_URI=mongodb://database:27017/LibreChat "$@"
}

render_umbrella > "${TEST_DIR}/umbrella-default.yaml"
render_umbrella \
  --set librechat-rag-api.serviceAccount.create=true \
  --set-string "librechat-rag-api.serviceAccount.annotations.iam\\.gke\\.io/gcp-service-account=rag@project.iam.gserviceaccount.com" \
  > "${TEST_DIR}/umbrella-created.yaml"

helm lint "${TEST_DIR}/rag-chart" --set postgresql.enabled=false --set-string global.librechat.existingSecretName=dummy >/dev/null
helm lint "${TEST_DIR}/rag-chart" --set postgresql.enabled=false --set serviceAccount.create=true --set-string global.librechat.existingSecretName=dummy >/dev/null

NODE_PATH="${REPO_ROOT}/node_modules${NODE_PATH:+:${NODE_PATH}}" TEST_DIR="${TEST_DIR}" node <<'NODE'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');

const loadDocs = (name) =>
  yaml.loadAll(fs.readFileSync(path.join(process.env.TEST_DIR, name), 'utf8')).filter(Boolean);

const findRagDeployment = (docs) => {
  const dep = docs.find(
    (doc) => doc.kind === 'Deployment' && doc.metadata?.labels?.['rag-component'] === 'rag',
  );
  assert.ok(dep, 'expected rag Deployment');
  return dep;
};

const findServiceAccounts = (docs) => docs.filter((doc) => doc.kind === 'ServiceAccount');

// 1. Default: no ServiceAccount resource, and pod spec omits serviceAccountName
{
  const docs = loadDocs('default.yaml');
  assert.equal(findServiceAccounts(docs).length, 0);
  const spec = findRagDeployment(docs).spec.template.spec;
  assert.equal(Object.hasOwn(spec, 'serviceAccountName'), false);
}

// 2. Existing SA (create=false, name=existing-sa): no ServiceAccount resource, pod uses existing-sa
{
  const docs = loadDocs('existing-sa.yaml');
  assert.equal(findServiceAccounts(docs).length, 0);
  const spec = findRagDeployment(docs).spec.template.spec;
  assert.equal(spec.serviceAccountName, 'existing-sa');
}

// 3. Created SA with auto-generated fullname
{
  const docs = loadDocs('created-default-name.yaml');
  const sas = findServiceAccounts(docs);
  assert.equal(sas.length, 1);
  assert.equal(sas[0].metadata.name, 'my-release-librechat-rag-api');
  assert.equal(sas[0].automountServiceAccountToken, true);
  assert.equal(Object.hasOwn(sas[0].metadata, 'annotations'), false);
  assert.equal(sas[0].metadata.labels['app.kubernetes.io/name'], 'my-release-librechat-rag-api-rag');
  const spec = findRagDeployment(docs).spec.template.spec;
  assert.equal(spec.serviceAccountName, 'my-release-librechat-rag-api');
}

// 4. Created SA with explicit name
{
  const docs = loadDocs('created-custom-name.yaml');
  const sas = findServiceAccounts(docs);
  assert.equal(sas.length, 1);
  assert.equal(sas[0].metadata.name, 'custom-sa');
  const spec = findRagDeployment(docs).spec.template.spec;
  assert.equal(spec.serviceAccountName, 'custom-sa');
}

// 5. Automount disabled
{
  const docs = loadDocs('automount-false.yaml');
  const sas = findServiceAccounts(docs);
  assert.equal(sas.length, 1);
  assert.equal(sas[0].automountServiceAccountToken, false);
}

// 6. fullnameOverride respected when generating SA name
{
  const docs = loadDocs('fullname-override.yaml');
  const sas = findServiceAccounts(docs);
  assert.equal(sas.length, 1);
  assert.equal(sas[0].metadata.name, 'custom-rag');
  assert.equal(findRagDeployment(docs).spec.template.spec.serviceAccountName, 'custom-rag');
}

// 7. Workload identity annotations rendered cleanly
{
  const docs = loadDocs('annotations.yaml');
  const sas = findServiceAccounts(docs);
  assert.equal(sas.length, 1);
  assert.deepEqual(sas[0].metadata.annotations, {
    'eks.amazonaws.com/role-arn': 'arn:aws:iam::111122223333:role/rag-api',
  });
}

// 8. Numeric string name remains a YAML string due to quote filter
{
  const docs = loadDocs('numeric-name.yaml');
  const spec = findRagDeployment(docs).spec.template.spec;
  assert.equal(typeof spec.serviceAccountName, 'string');
  assert.equal(spec.serviceAccountName, '12345');
}

// 9. Umbrella chart default: parent SA is created, RAG SA is not created and RAG Deployment omits serviceAccountName
{
  const docs = loadDocs('umbrella-default.yaml');
  const sas = findServiceAccounts(docs);
  assert.deepEqual(
    sas.map((sa) => sa.metadata.name),
    ['umbrella-rel-librechat'],
  );
  assert.equal(Object.hasOwn(findRagDeployment(docs).spec.template.spec, 'serviceAccountName'), false);
}

// 10. Umbrella chart with librechat-rag-api.serviceAccount.create=true
{
  const docs = loadDocs('umbrella-created.yaml');
  const sas = findServiceAccounts(docs);
  const ragSa = sas.find((sa) => sa.metadata.name === 'umbrella-rel-librechat-rag-api');
  assert.ok(ragSa, 'expected umbrella RAG ServiceAccount');
  assert.deepEqual(ragSa.metadata.annotations, {
    'iam.gke.io/gcp-service-account': 'rag@project.iam.gserviceaccount.com',
  });
  assert.equal(
    findRagDeployment(docs).spec.template.spec.serviceAccountName,
    'umbrella-rel-librechat-rag-api',
  );
}

console.log('PASS: librechat-rag-api serviceAccount renders standalone and under umbrella chart');
NODE
