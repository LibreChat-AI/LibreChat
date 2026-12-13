# @aslan/provisioning-sdk

Small Node 24 ESM client for provisioning discovery, owner-scoped reads, and offline acquisition planning. It uses the built-in `fetch` and pins Undici for environments that require an HTTP proxy.

## Safety boundary

This package is **read-only and plan only**. It cannot acquire, reconcile, change lifecycle state, bind, or clean up resources. `plan` performs no network I/O, requires a caller-supplied idempotency key, and acquires nothing. Acquisition remains in the native `acquire_proxy` tool and its approval flow.

Upstream supplier payloads are exposed as `unknown` inside a discriminated response envelope; the SDK does not invent a supplier schema. Service, network, and parsing failures return a sanitized `{ code, message }` error without upstream response text or credentials. When proxy variables are present, `EnvHttpProxyAgent` handles them without changing ordinary direct-fetch behavior. Attached SRT requires its filtered proxy even for loopback, so ambient `NO_PROXY` does not bypass that proxy; SRT's domain allowlist remains the network boundary.

## SDK

Set `baseURL` and `token` explicitly. `fetchImpl` is an optional fetch-compatible injection and `timeoutMs` defaults to 30 seconds.

```ts
import { ProvisioningClient } from '@aslan/provisioning-sdk';

const baseURL = process.env.PROVISIONING_BASE_URL;
const token = process.env.PROVISIONING_READER_TOKEN;
if (!baseURL || !token) {
  throw new Error('Provisioning reader configuration is required');
}

const client = new ProvisioningClient({ baseURL, token });
const providers = await client.providers();
const cities = await client.discover('cities', { country: 'us' }, 'byteful');
const options = await client.options({ country: 'us', city: 'austin' }, 'byteful');
const resources = await client.resources('persona-id');
const operation = await client.operation('persona-id', 'operation-id');
const events = await client.events('persona-id', 'resource-id');

const plan = client.plan({
  personaId: 'persona-id',
  resourceProvider: 'byteful',
  selection: { country: 'us', city: 'austin' },
  idempotencyKey: 'caller-selected-stable-key',
});
```

Each request resolves to one of:

```ts
{ ok: true, status: number, data: unknown }
{ ok: false, error: { code: string, message: string } }
```

The standalone `createAcquisitionPlan` export provides the same pure planning operation without constructing a client. Invalid configuration, method arguments, and plan input throw `ProvisioningError`, whose `toJSON()` returns only `{ code, message }`.

## CLI

Build first, then use the `provision` bin. Network commands read `PROVISIONING_BASE_URL` and `PROVISIONING_READER_TOKEN` from the environment; `plan` needs neither.

```sh
provision providers --json
provision discover --provider byteful --field cities --selection '{"country":"us"}' --json
provision options --provider byteful --selection '{"country":"us","city":"austin"}' --json
provision resources --persona ID --json
provision operation --persona ID --operation ID --json
provision events --persona ID --resource ID --json
provision plan --provider byteful --persona ID --selection '{"country":"us"}' --key stable-key --json
provision --help
```

Command results are JSON on stdout; diagnostics are JSON on stderr. Exit codes are `0` for success, `1` for request/service failures, and `2` for invalid usage, configuration, or plan input. The CLI never prompts interactively.

## Development

```sh
npm ci
npm run build
npm test
```

Tests use injected fetch implementations and make no real network calls.
