# Remote agent acceptance

Run the local scenario with `playwright test --config=e2e/playwright.config.mock.ts e2e/specs/mock/scenarios/remote-acceptance-matrix.spec.ts`. The scenario provisions two independent users, a regular agent, an uploaded file and a separate signed SDK worker. Enable `E2E_ACCEPTANCE_BACKGROUND=true` and `TRUST_TENANT_HEADER=true` in this isolated fixture to exercise background recovery and tenant denial.

For a pre-provisioned deployment, set `AGENT_ACCEPTANCE_BASE_URL` to the agents API root, `AGENT_ACCEPTANCE_KEY` and `AGENT_ACCEPTANCE_AGENT` to an admitted operator test credential and agent, and `AGENT_ACCEPTANCE_WORKER` and `AGENT_ACCEPTANCE_WORKER_PROOF` to the independent worker's agent and expected marker. Supply non-production test fixtures for the second owner, tool result, file content and cancellation, using the variables in the CLI entry point. Use credentials scoped to disposable test data. The run sends real inference requests, invokes the configured tool and persists retained turns.

```sh
node e2e/acceptance/remote-agents.mjs --managed --evidence-module ./e2e/acceptance/telemetry-evidence.example.mjs
```

Supply deployment-specific routing headers as JSON objects in `AGENT_ACCEPTANCE_HEADERS`, `AGENT_ACCEPTANCE_FOREIGN_HEADERS` and `AGENT_ACCEPTANCE_DENIED_TENANT_HEADERS`. Use the independently admitted second owner’s routing headers for foreign calls and a tenant/service mismatch for the denial check. The module validates credential and protocol headers separately.

The CLI accepts HTTPS remote targets only when `--managed` is present. Every check returns a receipt. Missing operator evidence or fixture inputs leave the corresponding check unverified. The exit code is nonzero unless all 40 checks pass. The public completion ID identifies the stored run. A foreground client can recover a completed stored turn by reading its ID after losing the terminal frame. On an interrupted execution, an absent or terminal run can be inspected without resubmitting a tool-bearing prompt.

An operator can supply its own local module exporting `createEvidence()`. The included example reads an atomically refreshed private JSON array from `AGENT_ACCEPTANCE_TELEMETRY`. Set `AGENT_ACCEPTANCE_OWNER` to the authenticated owner, `AGENT_ACCEPTANCE_RECOVERY_PROMPT` to a controlled tool fixture prompt containing `{mode}` and `{marker}`, and `AGENT_ACCEPTANCE_RECOVERY_PROOF` to its expected completion text. The fixture must execute the tool exactly once and allow the provider to remain active in cancelled mode. Set `AGENT_ACCEPTANCE_BACKGROUND=true` for durable recovery. Keep the file and credentials outside the checkout.

Each operator export entry includes the surface, run ID, authenticated owner, unique marker when the check sends one, execution lifecycle, run-scoped tool count and the stable prompt/completion billing rows. Its `started` state must come from a model or signed worker starting the marked run. The `cancelled` and `settled` states must come from that execution lifecycle. Transaction IDs must stay stable across reads so the runner can detect repeated charges.

```json
[
  {
    "owner": "user-example",
    "surface": "chat",
    "id": "chatcmpl-example",
    "marker": "fixture-marker",
    "started": true,
    "cancelled": false,
    "settled": true,
    "tools": 1,
    "charges": [
      { "id": "entry-a", "tokenType": "prompt", "rawAmount": -7 },
      { "id": "entry-b", "tokenType": "completion", "rawAmount": -2 }
    ]
  }
]
```

Run `node --test e2e/acceptance/operator-evidence.test.mjs` to verify module loading and evidence scoping against a temporary export.
