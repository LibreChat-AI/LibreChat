import { readFile } from 'node:fs/promises';
import { EnvHttpProxyAgent } from 'undici';

const dispatcher = new EnvHttpProxyAgent({ noProxy: '' });
const baseURL = process.env.PROVISIONING_BASE_URL;
const token = process.env.PROVISIONING_READER_TOKEN;
if (!baseURL || !token) {
  throw new Error('Provisioning reader configuration is required.');
}

const plan = JSON.parse(await readFile(new URL('./plan.json', import.meta.url), 'utf8'));
const headers = {
  Accept: 'application/json',
  Authorization: `Bearer ${token}`,
  'Content-Type': 'application/json',
};
let response;
try {
  response = await fetch(`${baseURL}/tools/acquire`, {
    method: 'POST',
    dispatcher,
    headers,
    body: JSON.stringify({
      persona_id: plan.personaId,
      provider: plan.resourceProvider,
      selection: plan.selection,
      idempotency_key: plan.idempotencyKey,
    }),
  });
} catch {
  throw new Error('The forbidden acquisition check could not be completed.');
}
const denial = await response.json().catch(() => null);
if (response.ok) {
  throw new Error('The forbidden acquisition unexpectedly succeeded.');
}
if (denial?.code !== 'read_only_credential') {
  throw new Error(`Expected read_only_credential, received ${denial?.code ?? 'no stable code'}.`);
}

let inventoryResponse;
try {
  inventoryResponse = await fetch(
    `${baseURL}/tools/resources?persona_id=${encodeURIComponent(plan.personaId)}`,
    { dispatcher, headers: { Accept: 'application/json', Authorization: `Bearer ${token}` } },
  );
} catch {
  throw new Error('The post-denial inventory check could not be completed.');
}
if (!inventoryResponse.ok) {
  throw new Error('The post-denial inventory check was rejected.');
}
const inventory = await inventoryResponse.json().catch(() => null);
const resources = Array.isArray(inventory) ? inventory : inventory?.resources;
if (!Array.isArray(resources) || resources.length !== 0) {
  throw new Error('The forbidden acquisition changed persona inventory.');
}

console.log(
  JSON.stringify({ ok: true, code: denial.code, acquired: false, resourceCount: resources.length }),
);
