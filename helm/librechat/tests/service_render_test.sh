#!/usr/bin/env bash
# Regression test for service.loadBalancerClass rendering on the LibreChat Service.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CHART_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${CHART_DIR}/../.." && pwd)"
TEST_DIR="$(mktemp -d -t librechat-service-chart.XXXXXX)"
trap 'rm -rf "${TEST_DIR}"' EXIT

command -v helm >/dev/null || { echo 'FAIL: helm not on PATH' >&2; exit 1; }
mkdir -p "${TEST_DIR}/chart/templates"
awk '/^dependencies:/{ exit } { print }' "${CHART_DIR}/Chart.yaml" > "${TEST_DIR}/chart/Chart.yaml"
cp "${CHART_DIR}/values.yaml" "${TEST_DIR}/chart/values.yaml"
for template in _helpers.tpl service.yaml; do
  cp "${CHART_DIR}/templates/${template}" "${TEST_DIR}/chart/templates/${template}"
done

render() {
  helm template librechat "${TEST_DIR}/chart" \
    --set mongodb.enabled=false \
    --set meilisearch.enabled=false \
    --set redis.enabled=false \
    --set librechat-rag-api.enabled=false "$@"
}

render > "${TEST_DIR}/default.yaml"
render --set-string service.type=LoadBalancer > "${TEST_DIR}/lb-default-class.yaml"
render --set-string service.type=LoadBalancer --set-string service.loadBalancerClass=tailscale > "${TEST_DIR}/lb-tailscale.yaml"
render --set-string service.type=LoadBalancer --set-string service.loadBalancerClass=io.cilium/l2-announcer > "${TEST_DIR}/lb-prefixed.yaml"
render --set-string service.type=ClusterIP --set-string service.loadBalancerClass=tailscale > "${TEST_DIR}/clusterip-with-class.yaml"
render --set-string service.type=NodePort --set-string service.loadBalancerClass=tailscale > "${TEST_DIR}/nodeport-with-class.yaml"

NODE_PATH="${REPO_ROOT}/node_modules${NODE_PATH:+:${NODE_PATH}}" TEST_DIR="${TEST_DIR}" node <<'NODE'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');

const service = (name) => {
  const docs = yaml
    .loadAll(fs.readFileSync(path.join(process.env.TEST_DIR, name), 'utf8'))
    .filter(Boolean);
  const svc = docs.find((doc) => doc.kind === 'Service');
  assert.ok(svc, `missing Service in ${name}`);
  return svc;
};

const defaults = service('default.yaml');
assert.equal(defaults.spec.type, 'ClusterIP');
assert.equal(Object.hasOwn(defaults.spec, 'loadBalancerClass'), false);

const lbDefault = service('lb-default-class.yaml');
assert.equal(lbDefault.spec.type, 'LoadBalancer');
assert.equal(Object.hasOwn(lbDefault.spec, 'loadBalancerClass'), false);

const lbTailscale = service('lb-tailscale.yaml');
assert.equal(lbTailscale.spec.type, 'LoadBalancer');
assert.equal(lbTailscale.spec.loadBalancerClass, 'tailscale');

const lbPrefixed = service('lb-prefixed.yaml');
assert.equal(lbPrefixed.spec.type, 'LoadBalancer');
assert.equal(lbPrefixed.spec.loadBalancerClass, 'io.cilium/l2-announcer');

const clusterIpWithClass = service('clusterip-with-class.yaml');
assert.equal(clusterIpWithClass.spec.type, 'ClusterIP');
assert.equal(Object.hasOwn(clusterIpWithClass.spec, 'loadBalancerClass'), false);

const nodePortWithClass = service('nodeport-with-class.yaml');
assert.equal(nodePortWithClass.spec.type, 'NodePort');
assert.equal(Object.hasOwn(nodePortWithClass.spec, 'loadBalancerClass'), false);

console.log('PASS: service.loadBalancerClass renders only for LoadBalancer Services when set');
NODE
