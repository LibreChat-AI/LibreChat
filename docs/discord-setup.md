# Connect a Discord server

Use a Discord application dedicated to LibreChat. During command registration, LibreChat must be the only writer to the application's commands. Discord can replace a same-name command between the final check and creation.

Discord channels are off by default. Enabling them makes `/link`, `/status` and `/ask` available together after command registration. An agent answers only in a channel bound to it and only for a user who has linked their account there and still has access to that agent.

1. Enable the agents channel integration and its Discord provider in `librechat.yaml`. Leave `discord.gateway.enabled` and `discord.nativeReviews` off for signed interactions. Configure the same dedicated `DISCORD_SERVICE_TOKEN` of at least 32 characters on LibreChat and its Discord interaction service.
2. Open **Settings > Account > Discord applications** as a LibreChat installation manager. In the Discord Developer Portal, create an application and add the OAuth redirect URL shown in Settings to its redirect list. On the application's **Bot** page, turn on **Requires OAuth2 Code Grant**. LibreChat checks this setting when it verifies the application and refuses an application without it (`unsupported_installation`), because installation uses the authorization code flow to confirm the installing user's access to the selected server.
3. Choose **Add Discord application**. Enter the application ID, bot token and client secret from the portal. Save, then open the application's **Slash commands** and select **Register commands**. If Settings names a conflict, follow its Developer Portal instructions and choose Register again.
4. In the portal, set the Interactions Endpoint URL to the public HTTPS address of the signed interaction service followed by `/discord/<application-id>/interactions`. The service must be reachable for Discord's signature verification challenge.
5. Choose **Install Discord**, continue to Discord, select the server and authorize the installation. If you cancel, use **Retry** to start a fresh authorization. On return, LibreChat verifies the connected server against your current access. Reloading the result page checks the installation again.
6. In Settings, verify the server appears under connected Discord servers. Before binding a text channel, give the bot permission to view that channel, including its channel-specific overrides. Binding also requires permission to manage this installation and share the selected LibreChat agent.

A linked user can ask the bound agent a question with `/ask`. The answer is private by default. A user who selects the public option publishes the settled answer to that channel. Tool approvals and requests for additional input open in the user's LibreChat conversation.

## Run the signed interaction service

Run this command from the directory containing the deployment's `librechat.yaml` and environment file. Set `LIBRECHAT_IMAGE_TAG` to a release that includes signed Discord interactions; the default `latest` tag works only once a release includes this feature. To build matching images from a checkout before a release is published, append `-f docker-compose.discord-build.yml` before `--profile`.

```sh
docker compose -f docker-compose.yml -f docker-compose.discord.yml --profile discord up -d
```

The gateway listens on loopback port 3082 by default. Change the host port with `DISCORD_GATEWAY_PORT`. Route HTTPS POST requests for `/discord/<application-id>/interactions` to that port, preserving the raw request body and Discord signature headers. Route `/api/channels/discord/oauth/callback` to the ordinary LibreChat API. Keep control routes, health checks and metrics internal. The signed gateway uses HTTP, with native Discord ingestion and private Discord approvals off.

### Verify interactions at the edge

Give the API the private Ed25519 signing key in `DISCORD_EDGE_SIGNING_KEY` as base64-encoded PKCS#8 DER. Give the gateway the matching public key in `DISCORD_EDGE_VERIFY_KEY` as base64-encoded SPKI DER. Keep the private key on the API. The gateway uses its existing dedicated service credential to fetch the signed manifest of registered applications.

Upgrade every API replica before enabling the public key on the gateway. The gateway verifies signed PING locally and advertises direct replies for eligible commands. A gateway without the verification key uses the existing relay. When the manifest lists every application, the gateway refuses an unknown application id after one fresh read; if that read fails or takes longer than `edge.rereadWaitMs` (default 500, capped at half the interaction deadline), the API verifies the request instead. `edge.rereadIntervalMs` (default 1000) is the least time between two such reads. The API remembers ids it could not find for `edge.unknownCacheMs` (default 2000, 0 turns it off), up to `edge.unknownCacheSize` ids (default 1024). Before downgrading an API, disable the gateway verification key and allow up to 15 minutes for existing direct interactions to expire.

## Account linking modes

`/link` proves that the Discord member who ran it and the LibreChat user who approves in the browser are the same person. Choose the proof with `endpoints.agents.channels.discord.linking.mode`.

**`oauth` (default).** `/link` replies with a private **Link with LibreChat** button. The browser shows the server, channel and Discord handle that asked, and after the user approves it sends them to Discord to confirm which Discord account they are signed in to. The link activates only when that account is the one that ran `/link`; any other account cancels the request. Nothing extra is needed in the Developer Portal: this step uses the same OAuth redirect URL as installation.

**`modal_pin`.** Choose it when members cannot complete Discord OAuth in their browser, for example on shared or locked-down devices. `/link` replies with two private buttons:

1. **1. Open LibreChat** opens the approval page. It names the Discord handle, server and channel that asked and shows a six-character code after the user approves. Only that LibreChat user sees the code.
2. **2. Enter code** opens a Discord form, available only to the member who ran `/link`. Typing the code there links the account.

`linking.pinAttempts` (default 5, at most 10) limits wrong codes per request; a wrong code on the last attempt cancels the request and the member runs `/link` again. Running `/link` again after approval shows only **2. Enter code** for the same request.

Only the approving LibreChat user sees the code, and only the member who ran `/link` can type it, but a person can still be talked into reading their code to someone else, which links that person's LibreChat account to the other member. Tell users never to share the code; prefer `oauth` wherever members can sign in to Discord in their browser.

The code buttons and form are answered by the API at once, before the gateway's durable queue. Update the gateway before the API when you enable this release: an older gateway refuses the immediate replies the newer API sends (interaction types 4 and 9).

```yaml
endpoints:
  agents:
    channels:
      discord:
        linking:
          mode: modal_pin
          pinAttempts: 5
```

## Verify the deployment

1. Configure the normal LibreChat `DOMAIN_SERVER`, `DOMAIN_CLIENT`, `JWT_SECRET` and encryption settings (`CREDS_KEY` and `CREDS_IV`). Set the dedicated `DISCORD_SERVICE_TOKEN` (at least 32 characters and distinct from `CHANNEL_SERVICE_TOKEN` if Slack channels are also enabled) on both services. The Compose overlay sets `CHANNEL_PROVIDER=discord` and `LIBRECHAT_INTERNAL_URL` on the gateway.
2. As the deployment owner, enter the dedicated application's credentials in Settings and configure the OAuth callback and public interaction route in the Developer Portal. Register the commands, install the application into a test server and verify the returned server name after reload.
3. In the agent builder, bind a text channel that the bot can view. In that channel, run `/link`, approve as the intended LibreChat user in the browser, then finish the Discord check for the configured linking mode as the same Discord user.
4. Run `/status` and verify the linked state. Ask another channel member to confirm the reply is private. Run `/ask` with a harmless prompt and verify one private answer and one new conversation owned by the linked account. Verify a second user cannot read that conversation. Use an explicit public request separately to verify public delivery.

## Limit management requests

Each manager may make 300 settings reads and 30 management writes a minute by default, and Discord metadata is not cached. A lookup Discord refused is remembered by each process for 10 seconds (at most 4096 of them), so a bad token is not retried on every read. To change the ceilings or cache metadata briefly:

```yaml
endpoints:
  agents:
    channels:
      discord:
        management:
          readsPerMinute: 15
          writesPerMinute: 30
          metadataCacheMs: 45000
          refusalMemoryMs: 10000
          refusalMemorySize: 4096
```

A ceiling of `0` turns that limit off, and `refusalMemoryMs: 0` turns the refusal memory off. With a metadata cache lifetime set, a refusal is remembered for that lifetime instead, up to 60 seconds. The counters use Redis when `USE_REDIS` is set; if Redis is unavailable, requests are let through rather than refused.

### Limit concurrent bot reads

Set `endpoints.agents.channels.discord.pacer.readConcurrency` to an integer from 1 to 3. The default allows up to three requests to distinct Discord buckets. The remaining consecutive 401 allowance can further reduce that number. Set it to 1 to serialize operations while keeping the existing breaker threshold. A waiting write drains active readers before new reads begin. Half-open credential probes run alone. Reads that have not learned their Discord bucket wait for other reads on the same major resource.

## Logs and metrics

LibreChat writes one `info` line per Discord decision. Lines carry only the fields below: no prompts, tokens, message content, user, server or channel IDs. `correlationId` is the Discord interaction ID and joins all three events; `traceId` joins the API line to the gateway line.

| Event                      | Fields                                                                                                                                                                             |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `discord.ingress.decision` | `correlationId`, `applicationId`, `path` (`ping`, `durable`, `refused`), `command`, `outcome` (`accepted`, `duplicate`, `refused`), `reason`, `httpStatus`, `latencyMs`, `traceId` |
| `discord.delivery.outcome` | `correlationId`, `applicationId`, `command`, `route`, `attempts`, `httpStatus` (0 when nothing was sent), `outcome` (`ok`, `retry`, `discard`), `reason`                           |
| `discord.worker.decision`  | `correlationId`, `applicationId`, `command`, `stage`, `outcome` (`prepared`, `delivered`, `deferred`, `discarded`, `handoff`), `reason`, `attempts`, `lagMs`                       |

`correlationId` is absent from an ingress line refused before the interaction was verified and parsed. `reason` is always a fixed code, such as `bad_signature`, `timestamp_skew` or `rate_limited`.

With `METRICS_SECRET` set, the LibreChat `/metrics` endpoint adds:

- `discord_ingress_requests_total{path, command, outcome, http_status}`
- `discord_ingress_latency_seconds{path}`
- `discord_worker_queue_lag_seconds` (first claim of each interaction) and `discord_worker_active_leases`
- `discord_delivery_outcomes_total{route, outcome, http_status}`
- `discord_pacer_ratelimit_waits_total{scope}`
- `discord_pacer_invalid_requests_total{status}` (401, 403 and 429 responses, which count toward Discord's invalid request limit)

The gateway logs `discord_ingress_relayed` with `applicationId`, `status`, `latencyMs` and `traceId`, and exposes `channel_gateway_discord_interactions_total{status}` and `channel_gateway_discord_relay_seconds`. Its `/metrics` answers only a scraper that sends `Authorization: Bearer <METRICS_SECRET>`; without `METRICS_SECRET` on the gateway it returns 401. The Compose files pass `METRICS_SECRET` through, and the Helm chart reads it from `channelGateway.metricsSecretKey` in the gateway Secret.

The gateway reads a request body before it takes a dispatch slot. `INGRESS_SOURCE_READERS` and `INGRESS_READERS` on the gateway bound the bodies read at once from one source address and from all of them (by default twice and four times the dispatch capacity), and `INGRESS_READ_TIMEOUT_MS` bounds how long one body may take (by default half the interaction deadline). Behind a reverse proxy every request shares one source address, so raise `INGRESS_SOURCE_READERS` there.

Suggested alerts:

- Fast path (code buttons and form): p95 of `discord_ingress_latency_seconds{path="fast"}` above 500 ms.
- Durable path ACK: p95 of `discord_ingress_latency_seconds{path="durable"}` above 1,500 ms.

## Rotate the credential key

> **Warning:** `CREDS_KEY` also encrypts credentials outside Discord (user API keys, plugin and MCP
> credentials, Slack tokens), and those have no previous-key reader. Changing `CREDS_KEY` makes
> them unreadable. Rotate only on a deployment that stores no such credentials, or after
> re-entering them.

Discord bot tokens, client secrets and queued interactions are sealed with keys derived from
`CREDS_KEY`. To rotate it:

1. Stop the gateway and wait until queued interactions have drained (they expire after at most
   15 minutes). Per-member and per-channel queue limits and ordering are keyed with `CREDS_KEY`,
   so work queued under the old key must not overlap work queued under the new one.
2. Set `CREDS_KEY_PREVIOUS` to the current `CREDS_KEY` and set `CREDS_KEY` to the new 64-character
   hex key, then restart LibreChat and start the gateway.
3. In Settings, open each Discord application, choose **Update credentials** and save with the
   credential fields blank. The stored credentials are sealed with the new key; the application
   keeps its revision, so registered commands and linked accounts keep working.
4. After every application was saved and `inbox.retentionMs` (24 hours by default) has passed,
   remove `CREDS_KEY_PREVIOUS` and restart.

`CREDS_KEY_PREVIOUS` must be a 64-character hex key when set; any other value stops Discord from
reading stored data until it is fixed. Values stored before this format carry no key id and no
integrity tag: they are tried with both keys, and only a result that has the shape of a token or
an interaction is accepted. A retried `/ask` keeps its conversation across the restart, and a
redelivered interaction is still recognized as a duplicate while `CREDS_KEY_PREVIOUS` is set.

Upgrading to this release changes the stored format of queued interactions. Stop the gateway and
let the queue drain before replacing the API pods, so no older pod claims an interaction it
cannot read, and do not rotate `CREDS_KEY` in the same restart.

### External Discord workers

Each API or worker process works on up to `endpoints.agents.channels.discord.worker.concurrency` interactions at once (default 4), so one slow Discord call or agent dispatch does not hold the others. A command whose processing fails `worker.maxAttempts` times (default 5) gets a failure reply instead of retrying until its token lapses. The default `api` placement supports Mongo-only deployments. With `endpoints.agents.channels.discord.worker.placement: external`, set `USE_REDIS=true` and `USE_REDIS_STREAMS=true` on the API and worker and point both at the same Redis store and prefix. The worker needs shared generation state to detect approval and OAuth prompts and to stop the correct generation. Startup fails if external placement uses process-local generation streams.

Run `npm run discord:worker` with the API's Mongo, Redis, encryption settings and configuration. It consumes Discord jobs without binding an HTTP port. General agent-trigger deliveries stay on API hosts. Set `AGENT_TRIGGERS_SELF_URL` to the reachable API origin if the worker runs on a different host, or if the API runs with `PORT=0`; the worker does not start without it then. SIGTERM drains the Discord worker and closes its database connection. Mongo polling recovers missed inbox notifications.
