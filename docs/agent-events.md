# Agent events

Agent events let something that happens outside LibreChat start an agent run. Today the only
source is GitHub: a GitHub App posts signed deliveries about pull requests, and LibreChat turns
them into runs in two ways.

- **A subscription** starts a new conversation with an agent when an event arrives, for example
  when a review is submitted on a pull request.
- **A watch** continues a conversation that already exists. An agent that opened or was shown a
  pull request calls its `watch` tool, and from then on reviews, comments, finished checks and
  the close of that pull request arrive as turns in the same conversation. Nothing polls.

The feature is off by default. An operator registers one GitHub App for the deployment, someone
who holds the events capability connects an installation of it to a tenant, and each user then
subscribes their own agents in the agent builder. Runs act as the user who owns the
subscription.

> **Runs are refused until the legacy run indexes are dropped.** The run collection still
> carries two unique indexes from earlier releases (`scheduleId_1_scheduledFor_1` and
> `scheduleId_1`). While they exist, every delivery is verified and routed, and then refused when
> its run starts. The Events panel says so (see [Troubleshooting](#troubleshooting)). The
> release that drops the indexes lifts this; everything else in this guide can be set up before.

## Requirements

- Every API replica runs a version that knows event subscriptions before `enabled` is set. An
  older replica would run a subscription's delivery without its tool grant.
- A public HTTPS address GitHub can reach: `<DOMAIN_SERVER>/api/agents/events/in/github`.
- Either Redis-backed resumable streams (`USE_REDIS_STREAMS=true`) or, on a single process,
  `SCHEDULES_SINGLE_PROCESS=true`. Without one of them the two background jobs (ending stale
  runs, and asking GitHub to redeliver failed deliveries) do not start. Deliveries are still
  received.
- A run that needs a tool approval can only wait for it on a deployment with a shared stream
  store and a durable checkpointer, the same requirement scheduled chats have. Elsewhere the
  run starts without the approval wiring and the call that needs approval is refused.

## 1. Decide who manages events

Two system capabilities cover the setup work. They are separate from the per-user
`AGENT_EVENTS` permission of [step 3](#3-configure-librechat), which only lets a user subscribe
their own agents.

| Capability      | Lets its holder                                                                                           |
| --------------- | --------------------------------------------------------------------------------------------------------- |
| `read:events`   | List the tenant's connections and dead letters                                                            |
| `manage:events` | Connect, suspend, resume and remove connections; requeue and dismiss dead letters. Includes `read:events` |

They are granted separately because a queued delivery carries its owner's identity:
requeueing one runs an agent as that user.

**Who holds them.** The `ADMIN` role is given every system capability at startup, these two
included. No other role holds them until granted.

**Granting them to another role.** Capabilities are granted to roles through the admin grants
API. The caller needs `access:admin` and `manage:roles`, and must hold the capability being
granted. `$TOKEN` is the caller's LibreChat access token; keep it in a shell variable.

```bash
# give the role EVENT_MANAGER the capability (the role must already exist)
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"principalType":"role","principalId":"EVENT_MANAGER","capability":"manage:events"}' \
  "$DOMAIN/api/admin/grants"

# what a role holds
curl -s -H "Authorization: Bearer $TOKEN" "$DOMAIN/api/admin/grants/role/EVENT_MANAGER"

# take it back (the capability is URL-encoded)
curl -s -X DELETE -H "Authorization: Bearer $TOKEN" \
  "$DOMAIN/api/admin/grants/role/EVENT_MANAGER/manage%3Aevents"
```

A grant goes to a role, not to a single user or group: to let one person manage events, give
them a role that holds the capability. Every grant and revocation is recorded in the audit
log. Nothing in `librechat.yaml` grants a capability.

A role that holds `manage:events` without `access:admin` cannot use the admin API of
[step 5](#5-connect-an-installation); the in-app path described there is for such roles.

## 2. Register the GitHub App

Create a GitHub App owned by the account or organization that operates the deployment
(Settings → Developer settings → GitHub Apps → New GitHub App). One app serves the whole
deployment.

| Setting                                                | Value                                                                                                                                                                     |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Webhook → Active                                       | on                                                                                                                                                                        |
| Webhook URL                                            | `<DOMAIN_SERVER>/api/agents/events/in/github`                                                                                                                             |
| Webhook secret                                         | a long random value; keep it for `webhookSecret` below                                                                                                                    |
| Callback URL                                           | where GitHub returns the person connecting an installation, with the `code` and `state` the bind needs; see [step 5](#5-connect-an-installation) for which address to use |
| Request user authorization (OAuth) during installation | on                                                                                                                                                                        |
| Repository permissions                                 | **Metadata**: read (always granted). **Pull requests**: read. **Checks**: read. **Issues**: read                                                                          |
| Subscribe to events                                    | Pull request, Pull request review, Pull request review comment, Issue comment, Check suite                                                                                |
| Where can this GitHub App be installed?                | your choice; "Any account" lets other organizations install it                                                                                                            |

Then, on the app's settings page, generate a **private key** and a **client secret**.

What each permission is for:

- **Pull requests** and **Checks** are what GitHub requires before it sends the pull request,
  review, review comment and check suite events.
- **Issues** is what GitHub's documentation requires for the Issue comment event, which is
  how a comment in a pull request's conversation arrives. Comments on plain issues are
  ignored.
- **Metadata** covers the two questions LibreChat asks GitHub with the installation's token:
  whether the installation can read a repository (`GET /repos/{owner}/{repo}`, when an agent
  watches a pull request) and whether the account that caused an event may write to the
  repository (`GET /repos/{owner}/{repo}/collaborators/{login}/permission`).

The app needs no write permission. LibreChat never writes to GitHub through it; whatever an
agent does to a repository it does with its own tools.

GitHub sends the `installation` event to every app without a subscription. LibreChat uses it
to follow an installation being suspended, resumed or removed.

The events LibreChat reads, and nothing else:

| GitHub event                  | Action      | In the Events panel                   |
| ----------------------------- | ----------- | ------------------------------------- |
| `pull_request_review`         | `submitted` | A pull request review is submitted    |
| `pull_request_review_comment` | `created`   | A review comment is posted            |
| `issue_comment`               | `created`   | A comment is posted on a pull request |
| `check_suite`                 | `completed` | Checks finish on a pull request       |
| `pull_request`                | `closed`    | A pull request is closed or merged    |

Every other event or action is answered `202 { "code": "ignored" }`.

## 3. Configure LibreChat

Put the app's credentials in the environment. The configuration holds only the names of the
variables, so the values never appear in `librechat.yaml` or in a config document.

```bash
# .env — names are yours to choose; these match the example below
GITHUB_EVENTS_APP_ID=          # the app's ID (or its client ID)
GITHUB_EVENTS_PRIVATE_KEY=     # the PEM, on one line with \n for line breaks, or with real line breaks
GITHUB_EVENTS_WEBHOOK_SECRET=
GITHUB_EVENTS_CLIENT_ID=       # needed to connect an installation, not to receive deliveries
GITHUB_EVENTS_CLIENT_SECRET=
```

```yaml
# librechat.yaml
interface:
  agentEvents:
    use: true # see and delete subscriptions, withdraw tool access, stop a conversation's watches
    create: true # add and edit subscriptions, allow tools

endpoints:
  agents:
    events:
      enabled: true
      github:
        appId: '${GITHUB_EVENTS_APP_ID}'
        privateKey: '${GITHUB_EVENTS_PRIVATE_KEY}'
        webhookSecret: '${GITHUB_EVENTS_WEBHOOK_SECRET}'
        clientId: '${GITHUB_EVENTS_CLIENT_ID}'
        clientSecret: '${GITHUB_EVENTS_CLIENT_SECRET}'
```

- `endpoints.agents.events` is read from `librechat.yaml` only. A value that is not a
  `${NAME}` reference fails validation.
- `interface.agentEvents` seeds the `AGENT_EVENTS` permission of the roles at startup. It is
  off for every role, administrators included, until set.
- For GitHub Enterprise Server or a `*.ghe.com` tenant, set `github.host`.
- Binding an installation also needs `JWT_SECRET` (it signs the short-lived install link) and
  uses `DOMAIN_SERVER` to report the webhook URL.

Every field, its range and its default are listed beside the `events:` block in
[`librechat.example.yaml`](../librechat.example.yaml). The defaults are safe to leave alone.

Restart after changing the file or the environment.

## 4. Check the webhook

GitHub sends a `ping` when the app is created, and the app's **Advanced** tab lists every
delivery with LibreChat's answer. With events on and the credentials resolving, a ping is
answered `202 { "code": "ignored" }`. A ping sent before the server had the credentials can be
redelivered from that tab. See [Troubleshooting](#troubleshooting) for the other answers.

## 5. Connect an installation

An installation of the app has to be bound to a tenant before its events are routed.

Binding proves three things: the link was started by this person in this tenant, their GitHub
account can access the installation, and the installation belongs to this app. That takes a
round trip through GitHub, which returns to the app's **Callback URL** with `code`,
`installation_id` and `state` in the query string.

### In the app

<!-- TO FILL IN once the in-app connection flow is merged: the exact Callback URL to register
     on the GitHub App, the route names, and screenshots. Do not guess them. -->

A Connections dialog, opened from the agent builder's **Events** panel, is being added so that
anyone who holds `manage:events` can connect, suspend, resume and remove installations without
the admin API, and without needing `access:admin`. Holders of `read:events` will be able to see
the list. It also brings a page in LibreChat for GitHub's Callback URL to point at, so nothing
has to be copied from the address bar.

Until that is released, use the admin API below. When it is, this section will give the
Callback URL to register and the steps in the dialog.

### Through the admin API

Available today. Every route needs an access token whose holder has `access:admin` and the
events capability shown.

| Route                                        | Capability                      | Does                                                                                      |
| -------------------------------------------- | ------------------------------- | ----------------------------------------------------------------------------------------- |
| `GET /api/admin/events/connections`          | `access:admin`, `read:events`   | Lists the tenant's connections, the webhook URL, and whether an install can start         |
| `POST /api/admin/events/connections/install` | `access:admin`, `manage:events` | Returns the links that start an install                                                   |
| `POST /api/admin/events/connections`         | `access:admin`, `manage:events` | Binds an installation to the caller's tenant                                              |
| `PATCH /api/admin/events/connections/:id`    | `access:admin`, `manage:events` | Suspends or resumes a connection: `{ "status": "suspended" }` or `{ "status": "active" }` |
| `DELETE /api/admin/events/connections/:id`   | `access:admin`, `manage:events` | Removes a connection                                                                      |

**The Callback URL for this path.** LibreChat serves no page for it yet, so the three values
are read from the browser's address bar. Any address works. A loopback address nothing listens
on, such as `http://127.0.0.1:9/agent-events`, keeps the values on the caller's machine: the
browser shows a connection error and the address bar still holds the query string.

1. Confirm an install can start:

   ```bash
   curl -s -H "Authorization: Bearer $TOKEN" "$DOMAIN/api/admin/events/connections"
   ```

   `configured` must be `true`. It is `false` while events are off, a credential does not
   resolve, the OAuth client is missing, or `JWT_SECRET` is unset.

2. Start the install:

   ```bash
   curl -s -X POST -H "Authorization: Bearer $TOKEN" "$DOMAIN/api/admin/events/connections/install"
   ```

   The answer has two links, each carrying a `state` good for 10 minutes and only for the
   caller and tenant that asked:
   - `url` installs the app. Open it, choose the account and the repositories, and approve.
   - `authorize` is for an installation that already exists. It asks only for the caller's
     authorization. The installation's id is the number at the end of its settings page
     address (`…/settings/installations/<id>`).

3. GitHub returns to the Callback URL. Copy `code`, `installation_id` and `state` from the
   address bar and bind, within 10 minutes:

   ```bash
   curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
     -d '{"installation":"<installation_id>","state":"<state>","code":"<code>"}' \
     "$DOMAIN/api/admin/events/connections"
   ```

   `201` returns the connection: its `id` (`conn_…`), the account it is installed on, and its
   status. If GitHub reports the installation suspended, the connection is stored suspended.

| Refusal                                 | Meaning                                                                                            |
| --------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `409 CONNECTION_NOT_CONFIGURED`         | Events are off, a credential or the OAuth client does not resolve, or `JWT_SECRET` is unset        |
| `403 CONNECTION_STATE_INVALID`          | The `state` expired, or was issued to another person or tenant                                     |
| `400 CONNECTION_CODE_INVALID`           | The `code` was already used or expired                                                             |
| `403 CONNECTION_NOT_ACCESSIBLE`         | The GitHub account that authorized cannot access that installation                                 |
| `404 CONNECTION_INSTALLATION_NOT_FOUND` | The installation is not one of this app's                                                          |
| `409 CONNECTION_TAKEN`                  | The installation is already bound to another tenant                                                |
| `503 CONNECTION_GITHUB_UNAVAILABLE`     | GitHub could not be reached or is limiting requests; `Retry-After` is set when GitHub named a wait |

Every write is recorded in the audit log (`event_connection.bound`, `.suspended`, `.resumed`,
`.removed`).

### After an installation is connected

When GitHub reports an installation suspended, resumed or uninstalled, the connection follows:
LibreChat asks GitHub for the installation's current state on each `installation` delivery
instead of trusting the delivery's action.

## 6. Subscribe an agent

Each user sets up their own subscriptions, on agents they can run. In the agent builder, save
the agent, then open **Events** and choose **Add event subscription**.

| Field                                                                | Meaning                                                                                                                                                                                                                                                                      |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Connection                                                           | The account the app is installed on                                                                                                                                                                                                                                          |
| Start a run when                                                     | One or more of the five events above                                                                                                                                                                                                                                         |
| Instructions                                                         | Sent with every event. The event's own text is passed to the agent as information, not as instructions                                                                                                                                                                       |
| Who can start a run                                                  | **People with write access** (the default): GitHub must confirm the account that caused the event may push to the repository. **Anyone**: every account. **Linked users**: accounts linked to a LibreChat user; nothing records such links yet, so this choice starts no run |
| Also start a run for events caused by bots                           | Off by default                                                                                                                                                                                                                                                               |
| Let the agent follow pull requests it works on from its conversation | Allows watches under this subscription (see below)                                                                                                                                                                                                                           |
| Only for                                                             | Repositories, branches and labels, comma separated; an empty field matches everything. An event that names no branch or labels does not pass a filter on them                                                                                                                |
| Gather events for … seconds                                          | Waits after the first event about a pull request so a review and its comments start one run. 0 starts a run for every event; empty uses the deployment's setting                                                                                                             |

**Tool access.** A run started by a subscription uses none of the agent's tools until the
owner allows some: open the subscription's **Tool access** and confirm which tools its runs may
use. The text that starts these runs is written by other people, so the choice is explicit and
has a fixed deadline. Saving any change to the subscription other than turning it off or on,
or the watch checkbox, ends the tool access; allow it again afterwards.

**Limits.** A subscription starts at most `runs.perHour` runs in a clock hour (20 by default,
never more than `runs.maxPerHour`), and it is turned off after `runs.failures` failed runs in
a row (5). A check suite that reports on several pull requests becomes at most `limits.fanout`
events.

The subscription's card shows its last run: finished, failed, ended early, waiting for an
approval in its conversation, skipped (hourly limit or balance), or an event that did not start
a run, with the reason.

## 7. Watches

With "Let the agent follow pull requests…" on, the agent gets two tools in its conversations
with the user who owns the subscription, while that subscription is on:

- `watch({ pullRequest })` takes a pull request's page URL or `owner/name#number`. LibreChat
  checks through the installation that it can read the repository, and from then on every
  listed event about that pull request arrives as a new turn in the conversation. Calling it
  again renews the watch. It answers `watching`, or `refused` with `invalid`, `not_accessible`
  (the installation cannot read the repository), `limit` or `unavailable` (GitHub could not be
  asked).
- `unwatch({ pullRequest })` stops it.

A conversation may follow `watch.maxPerConversation` pull requests at once (5), and a watch
ends by itself after `watch.ttlDays` days (14). The conversation shows a **Watching** row above
the composer, where the user can stop a watch. A watch is governed by its subscription: its
actor and bot rules, its tool access and its on/off state apply to each turn, and turning the
subscription or its watching off pauses the watch.

A watch follows every listed event about its pull request, not only the events its
subscription listens for. While a conversation watches a pull request, the subscription does
not also start a new conversation for the same event.

If a reply is still being generated when an event arrives, the turn waits for it.

## 8. Redelivery

GitHub does not retry a delivery that failed. One replica asks for them again: one minute after
start and then every `redeliver.intervalMinutes` (15), it lists the app's recent deliveries and
asks GitHub to redeliver each event whose attempts all failed on the receiving side (a 5xx, or
no answer). A delivery LibreChat refused on purpose (401, 400, 413, 404) is never asked for
again. An event is asked for at most `redeliver.maxAttempts` times (3), and not once it is
older than `redeliver.lookbackHours` (72; GitHub keeps deliveries three days, seven on
Enterprise Server). A redelivery arrives signed like any other, and one that already ran is
recognised by its body and starts nothing.

Set `redeliver.enabled: false` to turn it off.

## 9. Dead letters

A delivery that was queued and could not be run after its retries waits as a dead letter. A
delivery carries its owner's identity, so requeueing one runs an agent as that user. That is
why reading and acting are separate capabilities.

### In the app

<!-- TO FILL IN once the in-app dead-letter list is merged: where it opens from and what each
     action is called. Do not guess them. -->

A dead-letter list is being added to the app for holders of `read:events`, with requeue and
dismiss for holders of `manage:events`. Until that is released, use the admin API below.

### Through the admin API

Available today.

| Route                                       | Capability                      | Does                            |
| ------------------------------------------- | ------------------------------- | ------------------------------- |
| `GET /api/admin/events/dead?limit=&offset=` | `access:admin`, `read:events`   | Lists the tenant's dead letters |
| `POST /api/admin/events/dead/:id/requeue`   | `access:admin`, `manage:events` | Queues the delivery again       |
| `DELETE /api/admin/events/dead/:id`         | `access:admin`, `manage:events` | Dismisses it                    |

Both writes are recorded in the audit log.

## Troubleshooting

What GitHub shows for a delivery (the app's **Advanced** tab), or what `curl` gets:

| Answer                                                                       | Meaning                                                                                                                                                                                                                |
| ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `404 { "code": "not_found" }`                                                | Events are off (`enabled` is not `true`), or the path names another provider                                                                                                                                           |
| `503 { "code": "unconfigured" }`                                             | Events are on but a GitHub credential reference does not resolve, or `host` is not valid                                                                                                                               |
| `401 { "code": "signature" }`                                                | The webhook secret on the app and the one LibreChat reads differ, or the body was changed on the way (a proxy that re-encodes it)                                                                                      |
| `413 { "code": "too_large" }`                                                | The body is longer than `maxBodyBytes`                                                                                                                                                                                 |
| `400 { "code": "malformed", "field": … }`                                    | A listed event whose body does not read as one                                                                                                                                                                         |
| `202 { "code": "ignored", "reason": … }`                                     | An event (`event`), action (`action`) or item (`item`) LibreChat does not listen for: a ping, a comment on a plain issue, or a check suite GitHub lists no pull request for, as it does for a pull request from a fork |
| `202 { "code": "unbound" }`                                                  | The installation is not connected to a tenant (step 5)                                                                                                                                                                 |
| `202 { "code": "suspended" }`                                                | The connection is suspended                                                                                                                                                                                            |
| `200 { "code": "installation", "state": … }`                                 | An installation was suspended, resumed or removed, and the connection now says so                                                                                                                                      |
| `202 { "code": "routed", "enqueued": n, "duplicates": n, "skipped": { … } }` | Read and routed. `enqueued` is the runs or turns queued                                                                                                                                                                |
| `503 { "code": "unavailable" }`                                              | LibreChat could not finish (database, or GitHub when asking about an account). The redelivery job asks for it again                                                                                                    |

`skipped` counts, per reason, the subscriptions and watches an event did not start a run for:

| Reason                                 | Meaning                                                                                                                               |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `off`, `event`                         | The subscription is off, or does not listen for this event                                                                            |
| `repository`, `branch`, `label`        | A filter does not hold                                                                                                                |
| `bot`                                  | The event was caused by a bot and the subscription does not let bots in                                                               |
| `actor`                                | GitHub did not confirm the account may write to the repository                                                                        |
| `unknown`                              | GitHub could not be asked about the account                                                                                           |
| `linked`                               | The subscription lets in linked users only, which nothing records yet                                                                 |
| `watch`                                | A stored watch is no longer allowed by its subscription                                                                               |
| `watched`                              | A conversation watching the pull request continues instead of a new one starting                                                      |
| `connection`, `installation`, `target` | The subscription belongs to another connection, the event came through another installation, or it targets something nothing runs yet |

Other things an operator or user sees:

| Seen                                                                                                                                                           | Meaning                                                                                                                                                      |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Events panel: "No app is connected to send events yet…"                                                                                                        | No connection is bound to the tenant (step 5)                                                                                                                |
| Events panel: "Events cannot start runs on this deployment yet…"                                                                                               | The legacy run indexes still exist. Deliveries are refused when their run starts and leave nothing on the card. Lifted by the release that drops the indexes |
| Log: `[events] subscription <id>: run refused (blocked)`                                                                                                       | The same: one line per refused delivery                                                                                                                      |
| Log: `[events] subscription <id>: delivery refused (binding_mismatch)` / card: "The subscription was off or changed, or its tool access no longer matched it." | The subscription changed between the event being routed and its run starting                                                                                 |
| Log: `… delivery refused (provider_missing)` / card: "Its connection was not active."                                                                          | The connection was suspended or removed                                                                                                                      |
| Log: `… delivery refused (rbac_denied)` / card: "You no longer have access to this agent or to event subscriptions."                                           | The owner lost access to the agent or the `AGENT_EVENTS` permission                                                                                          |
| Card: "Skipped: hourly run limit reached"                                                                                                                      | `runs.perHour`, the owner's cap, or `runs.maxPerHour`                                                                                                        |
| Card: "Turned off after N runs in a row failed"                                                                                                                | `runs.failures`. Turn the subscription on to try again                                                                                                       |
| Card: "Runs without tools" / "Changed: allow tools again"                                                                                                      | No tool access is recorded, or it ended with an edit (step 6)                                                                                                |
| Card: "Waiting for your approval in its conversation"                                                                                                          | A run paused on a tool call that needs approval. Unanswered, it ends when the approval expires                                                               |
| Log: `[events] a delivery arrived but the GitHub App settings do not resolve`                                                                                  | The `503 unconfigured` case above                                                                                                                            |
| Log: `[events] redelivery pass stopped` with a code                                                                                                            | GitHub refused or limited the listing; the next pass tries again                                                                                             |
| Watching row: "Paused: …"                                                                                                                                      | The watch's subscription is off, no longer allows watching, or no longer covers the conversation                                                             |
| Admin API: `403` on `/api/admin/events/*` for someone who holds `manage:events`                                                                                | Their role lacks `access:admin` (step 1)                                                                                                                     |

A refused delivery is logged once, at warn, with no stack.

`rateLimits.agentEvents` does not apply to the webhook. It limits the authenticated,
API-key event routes; the webhook's only gate is the signature.
