import { writeFile } from 'node:fs/promises';
import { ProvisioningClient } from '@aslan/provisioning-sdk';

const baseURL = process.env.PROVISIONING_BASE_URL;
const token = process.env.PROVISIONING_READER_TOKEN;
if (!baseURL || !token) {
  throw new Error('Provisioning reader configuration is required.');
}

function data(result, operation) {
  if (!result.ok) {
    throw new Error(`SDK ${operation} failed: ${result.error.code}`);
  }
  return result.data;
}

const client = new ProvisioningClient({ baseURL, token });
const catalog = data(await client.providers(), 'providers');
const providers = Array.isArray(catalog) ? catalog : catalog?.providers;
if (!Array.isArray(providers)) {
  throw new Error('SDK providers returned no catalog.');
}
const ids = providers.map((provider) =>
  typeof provider === 'string' ? provider : (provider?.id ?? provider?.provider),
);
for (const provider of ['byteful', 'oxylabs', 'decodo']) {
  if (!ids.includes(provider)) {
    throw new Error(`SDK providers omitted ${provider}.`);
  }
}

const discovery = data(await client.discover('providers', {}, 'oxylabs'), 'discovery');
if (
  !Array.isArray(discovery?.options) ||
  !discovery.options.some((option) => option?.value === 'oxylabs')
) {
  throw new Error('SDK discovery did not return the oxylabs provider.');
}

const selection = { provider: 'oxylabs', kind: 'residential', target: { asn: 12345 } };
const options = data(await client.options(selection, 'oxylabs'), 'options');
if (options == null || typeof options !== 'object' || Array.isArray(options)) {
  throw new Error('SDK options returned an invalid response.');
}

const plan = client.plan({
  personaId: 'provisioning-pilot-persona',
  resourceProvider: 'oxylabs',
  selection,
  idempotencyKey: 'provisioning-pilot-selection-v1',
});
await writeFile(new URL('./plan.json', import.meta.url), JSON.stringify(plan), {
  encoding: 'utf8',
  mode: 0o600,
});
console.log(JSON.stringify({ ok: true, path: 'tasks/plan.json', acquired: false }));
