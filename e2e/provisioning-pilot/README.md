# Provisioning proxy SDK acceptance pilot

This disposable variant of the native BYOM harness drives the real LibreChat UI and attached-worker tool loop. It proves that the `provision` CLI and `@aslan/provisioning-sdk` can inspect the synthetic provisioning sandbox and save an exact acquisition plan without acquiring a resource. A deliberate direct `/tools/acquire` attempt with the reader credential must fail with `read_only_credential`, and the persona inventory must remain empty.

Only the model is deterministic. CLI pairing, native sandbox execution, file reads, command approvals, SDK HTTP requests, and reader authorization use their production paths. The test also reads the workspace `AGENTS.md`, which restricts scripts to read-only SDK/CLI operations and pure plans and reserves acquisition for native `acquire_proxy` after approval.

## Prerequisites

- The native BYOM prerequisites and a built code-interpreter checkout.
- Built `aslan/proxy-sdk` artifacts under `dist/src`. The package pins Undici for SRT-compatible proxy dispatch; copy that dependency into each worker workspace.
- Built `../provisioning-api/target/debug/provisioning-sandbox` and `provisioning-api` binaries with reader-token support.
- A dedicated, disposable loopback PostgreSQL database. The launcher creates a fresh random schema and drops only that schema at shutdown.

## Run

From the LibreChat root, the pilot selects its model hook and Playwright config automatically:

```sh
BYOM_CODE_REPO=/private/var/folders/1f/03gl7pw50693f_3z374vm_5w0000gn/T/opencode/code-interpreter \
PROVISIONING_PILOT=true \
SANDBOX_DATABASE_URL='postgres://provisioning:sandbox-only-password@127.0.0.1:57592/provisioning_sandbox' \
node e2e/byom/run.mjs
```

`PROVISIONING_SDK_REPO` defaults to `aslan/proxy-sdk`; set it to an absolute path to use another built checkout. `BYOM_MODEL_HOOK` and `BYOM_PLAYWRIGHT_CONFIG` remain explicit overrides for other harness variants.

## Assertions and isolation

1. One user registers and logs in, one real worker pairs, and a coding agent uses the attached native workspace.
2. The worker can read `AGENTS.md` through `read_file`.
3. `provision providers --json` returns `byteful`, `oxylabs`, and `decodo` in the persisted tool output.
4. `node tasks/plan.ts` calls SDK providers, discovery, and options, then uses the pure planning API to write `tasks/plan.json`. It never calls acquisition.
5. A separate `read_file` turn returns the exact plan: test persona `provisioning-pilot-persona`, provider `oxylabs`, the explicit synthetic residential ASN selection, and stable key `provisioning-pilot-selection-v1`, with no additional fields.
6. `node tasks/mutate.ts` sends that exact plan to the forbidden acquisition endpoint with the reader token. It requires a non-successful `read_only_credential` response and confirms zero persona resources.

Every run uses new MongoDB, Redis, Code API, LibreChat, pairing identity, worker workspace, provisioning API/gateway ports, and sandbox schema. The agent and reader tokens are independent random 64-character hex values. Only the reader token reaches Playwright and the worker; the agent token is not exposed to the test. A private workspace `node_modules/.bin/node` shim exports the reader environment to the SDK tasks and the CLI shebang because native SRT otherwise filters custom worker variables. The shim is executable only by the test user, is never printed, and is removed during test cleanup. Native command networking remains on the restricted preset with only `127.0.0.1` added to its domain allowlist. The provisioning launcher's output is discarded because it prints the gateway URL. No gateway URL, token, Playwright trace, screenshot, or video is written to test output. Child processes and the fresh sandbox schema are cleaned up on exit.
