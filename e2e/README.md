# LibreChat e2e

The mock e2e profile is the safest default for generated tests. It starts LibreChat with `e2e/config/librechat.e2e.yaml`, injects an in-process fake LLM (via `LIBRECHAT_TEST_RUN_HOOK`), creates an authenticated e2e user, and avoids real provider credentials.

## RUM privacy export regressions

Run the real HyperDX/OpenTelemetry SDK export checks without a running LibreChat,
database, collector, or model provider:

```sh
npx playwright test --config=e2e/playwright.config.rum.ts
```

The fixture bundles the production RUM adapter, records a synthetic DOM in Chromium,
and inspects the actual OTLP requests (including gzip/protobuf replay batches). It
checks proxy and direct-token modes, metadata/DOM URL redaction, and fresh and
already-recording transitions to a two-factor URL containing a fake login token.
Playwright traces are disabled so authentication-shaped test data is not retained in
HAR/trace artifacts.

## Automatic title regressions

The standard mock profile disables automatic titles. CI runs the title-enabled cases once on the first memory shard. To run them locally after building the app:

```sh
E2E_TITLE_CONVO=true npx playwright test --config=e2e/playwright.config.mock.ts \
  conversation-management.spec.ts --grep 'first-turn|final-title polling'
```

## Deployed-instance smoke test

The deployed profile exercises an existing LibreChat deployment without starting another app or
database. It uses the deployment's configured model provider and persists a real conversation, so
run it only with a dedicated test account in an environment where that traffic is expected.

First, create Playwright storage state by signing in through the deployment's normal login flow:

```sh
npx playwright codegen \
  --save-storage=e2e/storageState.json \
  https://librechat.example.com/c/new
```

Close codegen after sign-in, then run the smoke test:

```sh
E2E_BASE_URL=https://librechat.example.com \
  npm run e2e:deployed
```

The storage-state file contains session credentials. The default path is ignored by Git; do not
commit it or include it in test artifacts.

Set `E2E_STORAGE_STATE` when the auth file is mounted elsewhere. If the account has no default
model, set `E2E_DEPLOYED_MODEL` to the exact configured model label. `E2E_DEPLOYED_PROMPT` can
replace the short default prompt, and `E2E_IGNORE_HTTPS_ERRORS=true` supports deployments using a
self-signed certificate.

The profile deliberately has no global setup, database access, or web server. It verifies the
authenticated shell, sends one real prompt, reloads the resulting conversation, and deletes only
the conversation created by that run through LibreChat's authenticated API. Keep deterministic
provider behavior and destructive database fixtures in the mock profile instead.

## API key live test

`e2e/keys/live.ts` sends real agent runs to a running deployment with a personal API key, and
prints one line per case: case, `pass`/`fail`/`skipped`, HTTP status, duration, and on failure the
error code and a truncated body. It covers each entry point (chat completions, Responses, background
Responses, events), MCP servers by auth type, built-in tools, approval, refused keys, the rate,
concurrency and balance limits, long and incrementally delivered streams, replicas, and delegated
mode. It is a standalone Bun script with no dependencies.

```sh
bun e2e/keys/live.ts --dry-run           # what each case sends and whether it would run
bun e2e/keys/live.ts --rows 1,5,6.rate   # a row, or single cases by id
bun e2e/keys/live.ts --help              # every variable it reads
```

Everything comes from the environment. `LIVE_BASE_URL` defaults to `http://localhost:3080`;
`LIVE_KEY` is the test user's key. Each other case names the variables it needs (agents such as
`LIVE_AGENT` or `LIVE_AGENT_SIGNIN`, keys such as `LIVE_KEY_EXPIRED` or `LIVE_KEY_EMPTY`) and
reports `skipped` with the missing names when they are unset. An agent for an MCP case lists the
server's tools by name, or selects them all with `sys__all__sys_mcp_<server>`: the bare pin
`sys__server__sys_mcp_<server>` marks the server as attached but loads none of its tools, so a run
never reaches its sign-in and the MCP cases pass or fail for the wrong reason. Cases that need a
deployment feature stay skipped until it is enabled: `LIVE_BACKGROUND=1` when
`remoteApi.background.enabled` is on.
Keep the values in a mode-600 file and load it with `set -a; . file; set +a`; the script never
prints a key or token, and `--verbose` shows `Authorization` redacted.

The runs use the deployment's model provider and are billed to the key's owner. Use a dedicated
test account and a no-tool agent on an inexpensive model where possible. `6.rate` runs last and
spends the minute's rate window (about `LIVE_RATE_MAX` + 1 requests, refused before any model call);
it stops at the first 429. `4.background` prints a review link and waits for the key owner to
approve in the browser, up to `LIVE_APPROVAL_WAIT_SECONDS`.

## Email Delivery

The registered-email flow has a dedicated profile because enabling SMTP changes registration into a verification-required workflow. It starts a disposable local SMTP mailbox, verifies the setup account from the delivered message, and then tests the Settings → Account email change, verification link, notifications to both addresses, and login with the new address:

```sh
npm run e2e:email-change
```

The disabled-mode profile verifies that `ALLOW_EMAIL_CHANGE=false` hides the Account control,
rejects both request and confirmation endpoints, and sends no email:

```sh
npm run e2e:email-change:disabled
```

Override `E2E_SMTP_PORT` or `E2E_MAILBOX_PORT` if ports 1025 or 8025 are already in use. The mailbox binds only to `127.0.0.1` and is discarded with the test process.

## Harness address

The mock profile starts its own LibreChat at `http://localhost:3180` (a two-replica run also
uses 3181 and 3182), so it can run beside a normal deployment on 3080, and it never reuses a
server already listening on its port. Set `E2E_BASE_URL` to move it.

## Stream Stores and Shards

The mock profile uses the in-memory generation stream store by default. To exercise the same browser scenarios through a real Redis job store and pub/sub transport, start Redis on port 6379 and run:

```sh
npm run e2e:mock:redis
```

Memory mode explicitly disables Redis. Redis mode defaults to database 15 with a `LibreChatE2E` key prefix, and fails closed: the test server pings Redis and verifies that the generation job manager did not silently fall back to memory. Override `REDIS_URI` or `E2E_REDIS_KEY_PREFIX` when needed.

Pull request CI runs the complete mock suite in memory mode across thirty-six shards, plus a
focused Redis transport suite across four, planned from the same recorded timings. The Redis
suite covers streaming fidelity, steering, interrupts, resumptions, HITL approvals, completion,
thread folding, model icons, and usage:

```sh
npx playwright test --config=e2e/playwright.config.mock.ts --shard=1/36
npm run e2e:mock:redis:transport
```

The nightly schedule and manual workflow dispatch run the complete mock suite in both stream
modes, across thirty-six memory shards and ten Redis shards. A nightly whose head commit already
has a green push run on `dev` runs the Redis shards alone, because that push run passed the same
memory shards; a manual dispatch always runs both.

### Agent runs in a process of their own

`npm run e2e:hosted` runs `specs/hosted` against two processes, a web process and one that executes
agent runs (`endpoints.agents.host`, see [docs/agent-host.md](../docs/agent-host.md)). It needs
Redis (`REDIS_URI`, `redis://127.0.0.1:6379` by default). `setup/start-server-hosted.js` gives each
process its own MongoDB login, keeps the web process's secrets from the other one, and serves a
small control address with which a spec stops, kills and starts either of them. So the specs share
one start and run one after the other. The logs of both processes are in
`specs/.test-results/hosted`.

In CI this is the `web and run process` job. On a pull request it only runs when agent runs, the
two processes or the test itself changed.

### Finding the merge that broke `dev`

Merges to `dev` run the pull request profile at most once an hour, on the newest commit, so one run
can cover several merges. The summary of its `dev window` job lists every merge since the last green
run. To narrow a red run down, run the failing spec locally on the commits in that list, or let CI
test one of them. A manual run takes a branch, not a commit, so give the commit one:

```sh
git push origin <sha>:refs/heads/check/<sha>
gh workflow run playwright-mock.yml --ref check/<sha> -f coverage=pr
git push origin --delete check/<sha>   # once the run is done
```

A manual run of `dev` itself (`--ref dev -f coverage=pr`) starts at once, so a fix does not have to
wait for the hour to end.

The mock config runs one worker unless you pass `--workers`:

```sh
npx playwright test --config=e2e/playwright.config.mock.ts --project=chromium --workers=4 sidebar bookmarks
npx playwright test --config=e2e/playwright.config.mock.ts --project=chromium-serial sidebar bookmarks
```

- Global setup signs in one account per worker (`e2e/setup/global-setup.mock.ts`), each with
  the role of worker 0's account, which is the deployment's first and so an admin.
  `getE2EUser()` and `getSecondaryE2EUser()` return the account of the worker they run in, and
  the config points each worker's `storageState` at its own file. Worker 0 keeps
  `testuser@example.com`, so a one-worker run uses the accounts it always has.
- The sign-in is saved once, when the run starts, and every test loads it. Its refresh token lasts
  48 hours (`REFRESH_TOKEN_EXPIRY`, set in `e2e/setup/env.ts`), because the E2E launcher injects
  sessionless refresh for the test server and renews the cookie of the browser that asks, never
  the saved file: a token shorter than the run would leave every later test on the sign-in page,
  and one pass over the mock suite on one worker takes hours.
- A spec file is the unit of parallelism (`fullyParallel: false`): its tests run in order on one
  worker.
- Spec files that change what every worker sees belong to a second project, `<profile>-serial`
  (`chrome-serial` in CI): specs that spawn tooling, rewrite the server's base config, override
  config for a whole role or group, or set, reset or read a fake harness server's behavior and
  request log (label, code, RAG, git host, Flux, MCP app), which every worker's
  requests share, or start the management OIDC fixture, whose one port, user and tenant every
  management spec uses. `e2e/setup/serial.ts` finds them by those patterns, so a new spec that does
  any of this is serial without being listed. A spec that touches only its user's data, a
  tenant of its own, or a throwaway account runs beside any other. With one worker the serial
  project simply runs last. With more, run the two projects as two commands, as above: in one
  command Playwright can start the first serial file while the last parallel one is still
  running. The second command replaces the first one's HTML report and test results, so open or
  copy them in between.

CI retries a failed test, twice on the memory shards and three times on the Redis transport
suite, so the report carries a trace of each failed attempt and shows whether the failure
repeats. A test that passes only on a retry still fails the run (`failOnFlakyTests`), and the
job log and the job summary name it (`e2e/reporters/retried.mjs`). Local runs do not retry.

CI splits the complete suite by recorded duration rather than test count: each shard lists the
suite, and `.github/scripts/playwright-shards.mjs plan` hands out whole spec files longest-first
to the least-loaded shard by recorded seconds. A spec with no recorded time is estimated from its
test count, so new specs need nothing.

The timings keep themselves current. On each push to `dev`, `.github/workflows/playwright-timings.yml`
rebuilds them from the three most recent green runs on `dev` and publishes the result as an
`e2e-shard-timings` artifact, kept for 90 days. Every shard of a later run on any branch,
stacked pull requests and the nightly included, downloads the newest one built on `dev` that is
ten minutes or more older than its run, so all of its shards and any re-run of them read the same
copy: shards that planned from different timings would run a spec twice or not at all. Each shard
reports a digest of the file it planned from, and the `e2e` gate fails a run whose shards
disagree. `e2e/timings.mock.json` is the fallback when there is no artifact or it is malformed
(a failed download fails the shard instead), so it only needs rebuilding if the published timings
stop being refreshed. Rebuilding it is the command the workflow runs: each shard's report artifact
carries a `results.json`, so download the `playwright-report-memory-*` artifacts of a few recent
runs and rebuild the file from them. A spec measured by several runs is recorded at their mean,
which keeps one slow runner from skewing it:

```sh
for run in <run-id> <run-id> <run-id>; do
  gh run download "$run" --pattern 'playwright-report-memory-*' --dir "/tmp/e2e-reports/$run"
done
node .github/scripts/playwright-shards.mjs record --out e2e/timings.mock.json /tmp/e2e-reports/*
```

## Route handlers that fetch

A mock spec whose route handler calls `route.fetch()` takes `test` and `expect` from
`e2e/specs/mock/fixtures.ts` instead of `@playwright/test`. Closing a browser context disposes the
responses its handlers fetched, so a handler the app triggered just before the test returned
throws `Response has been disposed` and fails a test that had already passed, which
`failOnFlakyTests` turns into a failed shard. The fixture's `context` detaches the routes on the
context and its pages before Playwright closes it, and what a detached handler throws afterwards
is ignored. A context the spec opens itself with `browser.newContext()` closes through
`closeContext(context)` from the same module.

A spec that removes a route before its test ends calls `unroute(page, url, handler)` from that
module in place of `page.unroute()`. When `page.unroute()` removes a page's last route, Playwright
stops intercepting there and continues the requests its handlers were still working on, so a
handler in the middle of one throws `Route is already handled!` and fails the test. `unroute`
first adds a route that matches nothing, which keeps the page intercepting: handlers already
running answer their requests, and later requests reach the server.

`fixtures.spec.ts` fails and names the spec when one that fetches in a route handler, its own or a
helper's, takes Playwright's own `test`, calls `page.unroute()`, or closes a context it opened with
`context.close()` (`e2e/setup/routes.ts`).

## Harness servers and idle connections

Playwright sends `route.fetch()`, the `request` fixture and `page.request` through one keep-alive
agent per worker that never closes an idle socket and ignores a server's `Keep-Alive: timeout=N`
hint. A Node server closes an idle socket after `keepAliveTimeout` plus `keepAliveTimeoutBuffer`
(6 s by default), so a request that reuses the socket at that moment fails with `read ECONNRESET`
or `socket hang up`. The harness therefore runs LibreChat with `HTTP_KEEP_ALIVE_TIMEOUT_MS=0`, and
every fixture server the mock profiles start as a `webServer` passes its server through `keepIdleConnections()` from
`e2e/setup/keepalive.js`. A new fixture server that specs reach from Node does the same.
`fixtures.spec.ts` checks that each harness server answers without an idle deadline.

A spec that requests a TLS fixture server from Node uses its IP address, as `GIT_HOST_URL` in
`e2e/specs/mock/git.helpers.ts` does for the fake git host. By host name, Node.js 24.24.0 fails the
request with `socket hang up` when the worker stalls while it connects
([nodejs/node#68144](https://github.com/nodejs/node/issues/68144)).

## Agent events

The lane runs with agent events off, as a deployment does until an operator turns them on, so no
other scenario builds a run with a subscription lookup in it or sees an Events section in the agent
builder. The events scenarios (`e2e/specs/mock/scenarios/agent-events*.spec.ts`) turn them on for
themselves: `setRuntimeEvents` in `e2e/specs/mock/events.helpers.ts` writes the
`endpoints.agents.events` block into the server's base config, reloads it, and gives the lane's
role the permission to subscribe an agent; the file's `undoAfterEach` puts both back after every
test, passed, failed or timed out. That changes what every worker sees, so these specs run in the
serial project.

GitHub is `e2e/setup/fake-github-app.js`, mounted on the fake git host: one app, one install on
`example-org`, one repository, and three accounts with write access. `bindConnection` binds the
install through the admin routes the Admin Panel uses, and `deliver` posts a webhook signed with
the app's secret, as GitHub would. The events config may only name environment variables, so
`playwright.config.mock.ts` makes the app's throwaway key and secrets once a run and puts them in
the server's environment. The fake model calls the `watch` and `unwatch` tools for
`E2E_WATCH:<owner/repo#number>` and `E2E_UNWATCH:<owner/repo#number>`.

## Golden agent runs

`e2e/golden` records what an agent run does today at each way of starting one, so that a change to
one of them cannot alter another unseen. It needs no browser and no client build:

```bash
npm run build:data-provider && npm run build:data-schemas && npm run build:api
npm run e2e:golden
```

Each test file starts the real server (`e2e/setup/start-server.js`) with a memory MongoDB, and
talks to it over HTTP. The model provider and the MCP servers are small servers in the test
process: a case writes the provider's answers with `run.script`, and nothing of ours is mocked.
`redis.test.mts` needs Redis at `redis://127.0.0.1:6379/15`, or where `GOLDEN_REDIS_URI` says. It
holds the chat cases to the recordings made in memory, and `unattended.test.mts` needs it for the
scheduled runs that wait for their owner. `forged.test.mts` repeats chat cases with the fields only
the server may send, and holds them to the same recordings. The `standalone*.test.mts` files hold the
background cases to the recordings made on a replica set.

`files.test.mts` has no recordings. It checks which files of earlier turns an agent's code gets, with
`setup/fake-code-server.js` as the code service. `scope.test.mts` has none either: it checks that an
agent runs only the tools it was given, MCP and built-in alike, at each way of starting it.

`boundary.test.mts` has no recordings. Its model asks for whatever it likes, as if something it read
had told it to, and the run stays within what the agent was given and what the person it runs for may
do: no other tool, no address that is not allowed, no change without an approval, nothing of the
agent's author, and nothing of another tenant. `ways.mts` starts the same run in every way there is,
so a new way in is one more entry there and one more line in `STARTS`.

For every case the harness compares, with `recordings/<entry>/<case>.json`:

- what the caller got: the status and the body, or every event in order;
- what the provider was asked, and which headers each MCP tool call carried;
- the stored conversations, messages, usage records and API runs.

It also checks in every case, even while recording, that each provider attempt that reported usage
has exactly one usage record. Ids, times and durations are replaced in `normalize.mts`, and only
there.

`channels/` asks an agent in Slack and in Discord. The gateway and the Discord worker are the real
programs; Slack and Discord are small servers in the test process, so no workspace and no token is
needed. A tool that needs an approval runs once, after the person has approved it, and a tool that a
rule denies does not run. These files run in `channel-gateway.yml`, and here with a built gateway and
Redis:

```bash
npm run build --workspace @librechat/channel-gateway
node --test --import=./e2e/golden/ending.mts "e2e/golden/channels/*.test.mts"
```

`npm run e2e:golden:host` runs the same files with API runs in a process of their own
(`endpoints.agents.host`) and holds them to the same recordings. It needs Redis. It also fails when
such a run looks for a header or a field on its request that was not handed over. `host.test.mts`
ends that process in the middle of a run. Redis also makes the stored rows of some runs note which
run may write to them; `recordings/redis.json` holds how many rows of each case do. Refresh it with
`GOLDEN_UPDATE=true npm run e2e:golden:host`, which leaves the other recordings alone.

When a change is meant to alter a run, refresh the recordings and review their diff as part of the
change:

```bash
npm run e2e:golden:update
```

`known.test.mts` lists where the entry points differ today: those marked D are to go, those marked K
are meant. A fix fails there; delete its line and refresh the recordings. To look at a failed run, `GOLDEN_KEEP=true` keeps the
server's home with its log.

### Time to first token

`first.mts` compares how long a chat run takes to start on two builds: until the model receives its
request, and until the browser receives the first text. It runs both servers side by side on one
database and alternates between them in blocks of 10 runs, so a slower moment slows both alike.
The scripted model ends its answer only once the browser has the first text, as a real model spreads
its answer: when all of it arrives at once, the first text can wait for the end of the run.
One server process can be a few percent faster than another of the same build, so the runs are
spread over 20 rounds, each with a fresh pair of servers, and the 95% range resamples whole rounds.

Where a build sits matters too. A server from the checkout that also runs the comparison is about
1 ms slower than one from another folder, whichever code it has. So does which server is warmed up
and measured first: of two identical builds, the second was 0.8 ms faster with the plain agent at
5 ms per query and 1.2 ms slower with the tool, the subagent and the file at no delay. So both
builds are installed the same way in folders of their own, and they trade places, start order and
who leads from round to round (`golden/seats.mts`):

```bash
node e2e/golden/first.mts --calibrate --builds ../builds
```

That folder holds the built checkouts `before` and `after`, and `same`, a copy of `after`. They are
renamed during the run, which breaks npm's links between the workspaces on Windows.

It is not a test and needs a quiet machine: 1,000 runs per side for three scenes (a plain agent; an
agent with an MCP tool, a subagent and an attached file; a later turn of a long conversation), once
as they are and once with 5 ms added to each query. Those three start in chat. A change that API runs
meet needs `--scenes completions,responses` as well, by the same rule. The rule a change must pass:

| Check                                                   | Passes when                                                                                                                                                                  |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--calibrate`: `after` against its copy, 5 ms per query | Its 95% ranges include 0 and stay within ±2.5%. If not, run once more; a second miss means the result does not count                                                         |
| The change, 5 ms per query                              | Every median is less than 2% slower, and its 95% range does not lie entirely above the calibration range of the same run. A range entirely below it passes, marked as faster |
| The change, no delay                                    | Every median is at most 2 ms slower. These rows are reported only, and do not decide, when the calibration's medians differ by more than 1 ms                                |
| `count.mts`                                             | No new database or Redis call: the counts are exact                                                                                                                          |

The limits are in `golden/rule.mts`. They come from what two identical builds show, in CI, at 5 ms
per query with the plain agent:

| Run         | Rounds | Range, until the model | Range, until the first text |
| ----------- | ------ | ---------------------- | --------------------------- |
| 50203541079 | 20     | −1.95% to +1.21%       | −2.19% to +1.37%            |
| 50204203910 | 20     | −0.43% to +2.73%       | +0.07% to +2.80%            |
| 50304495065 | 20     | −2.12% to +0.53%       | −1.81% to +0.58%            |
| 50356429464 | 20     | −1.49% to +1.03%       | −1.35% to +1.15%            |
| 50355547112 | 20     | −1.58% to +1.04%       | −1.79% to +1.05%            |

The last two ran with both builds trading places. In all of them the build before still led every
round.

At 20 rounds a range reaches 1.2 to 1.8 points to each side of its middle, so a limit of ±1.5%
would turn away most runs of identical builds. With no delay, identical builds differed by up to
1.06 ms, which is why that limit is 2 ms.

In CI it is the manual workflow "Golden first token". Pushing a branch named `first-token/...` also
starts it against `dev`. The table is in the run's summary.

## Count budgets for a long thread

`e2e/specs/mock/scenarios/thread-budgets.spec.ts` opens a generated 250-row agent conversation and
holds what it costs the page to budgets. Every figure is a count taken from the built client, so
it is the same on a busy runner as on a quiet one, where a duration is not:

| Budget      | What it counts                                                  | What going over means                            |
| ----------- | --------------------------------------------------------------- | ------------------------------------------------ |
| `opened`    | Elements in the thread once it has mounted                      | Rows far from the reader hold more than they did |
| `read`      | Elements after scrolling back through every row                 | Every row is heavier                             |
| `step`      | Rows added in one frame while the thread mounts                 | The thread arrives in fewer, longer commits      |
| `listeners` | Listeners on `document` and `window` after reading every row    | Something listens once per row                   |
| `frame`     | Component renders in one streamed frame of a reply              | Each frame of a reply renders more               |
| `around`    | Of those, the renders outside every row                         | The page around the thread renders per frame     |
| `earlier`   | Renders inside rows that were already there, over a whole reply | Rows that did not change render again            |

The thread comes from `buildThread(rows)` in `e2e/specs/mock/thread.ts`: the same parts in the
same order on every machine, in the mix of a real working session (mostly tool calls under
activity labels and phases, reasoning between them, user turns long enough to collapse).
`seedThread(rows)` stores it as a conversation on the mock provider. The counting helpers are in
`e2e/specs/mock/counts.ts`; `installCounts(page)` has to run before the page loads. Elements are
counted inside the thread only, and the scenarios clear the user's other conversations first:
what the sidebar holds depends on the tests that ran before, and each conversation listed there
listens on the window.

A run prints `thread budgets (measured/budget): ...` and records each figure as an annotation on
the test. Each budget sits a little above today's figure. When a change goes over one, find out
what it added before touching the number: raise a budget only for a cost the change means to add,
and say so in the pull request. Lower a budget in the change that brings its figure down, so the
gain is kept.

## Property-based browser testing

Bombadil explores randomized sequences across the core chat loop, message branches,
parallel multi-conversation responses, model changes, reloads, and sidebar conversation
lifecycle operations:

```sh
npm run e2e:bombadil
```

Set `BOMBADIL_TIME_LIMIT` for longer local or scheduled runs. Failures leave a
reproducible trace under `e2e/.generated/bombadil-output`; rerun it with:

```sh
BOMBADIL_REPRODUCE=e2e/.generated/bombadil-output npm run e2e:bombadil:run
```

Reproducing a real violation is expected to fail the Playwright test. Before a
new run overwrites the active output, the harness archives it under
`e2e/.generated/bombadil-history/`. Reproduction can diverge when streaming
timing changes; Bombadil reports that explicitly.

The harness uses the credential-free mock-LLM profile, so exploration never sends
billable provider requests.

CI runs the broad property exploration for five minutes in the non-blocking
`Bombadil Property Exploration` workflow. If a property fails, download the
`bombadil-reproduction-*` artifact into
`e2e/.generated/bombadil-output/`, then reproduce it locally:

```sh
BOMBADIL_REPRODUCE=e2e/.generated/bombadil-output npm run e2e:bombadil:run
```

The accompanying `bombadil-diagnostics-*` artifact contains the captured CI log,
Playwright HTML report, and Playwright test results. A Bombadil failure produces
a workflow warning but does not block merge.

The default instruments inline JavaScript only because instrumenting LibreChat's
full Vite bundle can exceed Bombadil's driver timeout during stateful runs. Set
`BOMBADIL_INSTRUMENT_JAVASCRIPT=files,inline` for shorter coverage-guided
experiments.

The branch reload, fork submission, model/conversation, HITL pause/resume, and
mid-run steering lifecycle properties can be run independently:

```sh
npm run e2e:bombadil:branch-reload
npm run e2e:bombadil:fork-lifecycle
npm run e2e:bombadil:model-lifecycle
npm run e2e:bombadil:hitl
npm run e2e:bombadil:steering
```

These focused commands are diagnostic properties: they exit nonzero when they
reproduce a product invariant violation. Reproduce a focused trace with its
matching `:run` script and output directory, for example:

```sh
BOMBADIL_REPRODUCE=e2e/.generated/bombadil-output-hitl npm run e2e:bombadil:hitl:run
```

HITL drives a real `ask_user_question` checkpoint through the answer/resume
controller, reloads while the question is paused, answers it once, and reloads
the completed conversation. Steering submits an in-flight steer during a slow
MCP-backed run, checks that it moves exactly once from the composer anchor into
the response at the tool boundary, and reloads the applied state. The model
lifecycle property is the passing control. The branch reload and fork
properties preserve their minimal failing traces.

## Recording Tests

Use Playwright codegen when you want to turn an exploratory browser session into a draft test:

```sh
npm run e2e:record
```

That command builds the app, starts the LibreChat test server (with an in-process fake LLM) when needed, writes `e2e/storageState.json`, and opens Playwright codegen at `/c/new`. The npm script uses `http://localhost:3333` so it does not collide with a normal dev server on `3080`. Raw recordings are written to `e2e/recordings/` and ignored by git.

For a real local LibreChat config instead of the mock profile:

```sh
npm run e2e:record:local
```

Useful direct options:

```sh
node e2e/setup/record.js --url=http://localhost:3080/c/new
node e2e/setup/record.js --profile=local --no-output
node e2e/setup/record.js --auth-only
node e2e/setup/record.js --output=e2e/recordings/settings-draft.spec.ts
```

## LLM-Assisted Loop

1. Start `npm run e2e:record`.
2. Let the LLM use Computer Use to operate the headed Playwright browser.
3. Stop codegen after the workflow is captured.
4. Move the useful parts from `e2e/recordings/` into a committed spec under `e2e/specs/mock/`.
5. Replace brittle generated selectors with role, label, text, or `data-testid` locators.
6. Add assertions that prove the behavior, not just the clicked path.
7. Run the finished spec with `npm run e2e:mock -- <spec name>`.

Generated recordings are a draft, not the final test. The committed version should use the shared helpers in `e2e/specs/mock/helpers.ts` where possible, wait on network or visible UI state instead of fixed sleeps, and keep test data deterministic.

## PR screenshot pilot

`e2e/screenshots/playwright.config.ts` is an opt-in evidence capture lane, not a pixel-baseline suite. It runs the real app with the mock profile and a private ephemeral MongoDB, then captures welcome screens at desktop/mobile sizes in both themes. Desktop captures also include temporary chat and the settings dialog. No model request is made. Motion is reduced, so these stills do not prove transitions or streaming behavior.

Build and run each revision in its own clean worktree with its own locked install:

```sh
npm ci
npm run frontend
npx playwright install chromium
E2E_CAPTURE_SHA=$(git rev-parse HEAD) \
E2E_CAPTURE_DIR="$PWD/e2e/.generated/evidence-before" \
E2E_USE_MEMORY_MONGO=true \
E2E_BASE_URL=http://127.0.0.1:3333 \
npx playwright test --config=e2e/screenshots/playwright.config.ts
```

For a historical revision without this lane, copy the two `e2e/screenshots/*.ts` files into its worktree, leaving its application code and lockfile unchanged. Run the same scenario source on both revisions. Use a new output directory for every attempt: existing images are never overwritten. Run revisions sequentially, or give every fixture service its own port using the mock profile's `E2E_*_PORT` settings. Do not reuse a running development server or a real user's database.

Each PNG has a JSON sidecar containing the revision, browser version, viewport, theme, scenario hash, lockfile hash, built HTML hash, and image hash. Visible images must decode, fonts must finish loading, greeting springs must settle, and consecutive captures must match. A passing run and human inspection are both required before treating the pair as reviewed evidence; sidecars from a failed run are not complete evidence. Compare matching filenames between revisions. Pin the browser and font environment as well as the app revisions.

Keep storage state, traces, logs, and session data private. Check that the PNGs contain only intended synthetic test data before uploading with the attachment-capable `gh` described in the PR template, then read back the PR body to verify real asset URLs. Mark any pending visual review explicitly. Do not commit the images. A new surface has no before state; label it accordingly rather than substituting another screen.

## Running-chat rename rollout

`interface.runningChatRename` defaults to `true`. Set it to `false` during rolling upgrades
from a version without title ownership. After **every API replica** supports title ownership,
drain all title-generation tasks started on older replicas, then remove the override. The client
also requires the server's title-ownership capability; an old replica cannot advertise it.

With the fence off, running rows and unowned placeholder titles cannot be renamed.
Other menu actions remain available. Settled non-placeholder chats retain Rename.
The isolated mock profile enables the option because it contains no older replicas.
