# Agent events: one run against real GitHub

A runbook for checking [agent events](./agent-events.md) end to end with a real GitHub App: an
agent follows a pull request, and a review and a check result each arrive as a turn in its
conversation. Nothing in the test suite talks to GitHub, so this run is the first evidence that
the delivery shapes, permissions and redelivery endpoints behave as documented. Write down
anything that differs.

Use a throwaway database and a test repository. Steps marked **(needs the index drop)** cannot
pass while the legacy run indexes exist; [the last section](#dropping-the-legacy-indexes-for-the-test)
says how to drop them on the throwaway database.

Never paste a credential into a chat, an issue or a commit. Every command below keeps the
values in files or shell variables.

## What you do yourself

1. **A public address** for a local server, from any tunnel you trust, pointing at the API
   port (3080). Call it `$PUBLIC` (`https://…`, no trailing slash).
2. **A test GitHub App**, created from the manifest below.
3. **Five environment values**, written by the commands below without being shown.

### The manifest

Replace the two `PUBLIC` placeholders with your public address and save as `manifest.json`.

```json
{
  "name": "LibreChat events test",
  "url": "https://PUBLIC",
  "description": "Throwaway app for testing LibreChat agent events.",
  "public": false,
  "hook_attributes": {
    "url": "https://PUBLIC/api/agents/events/in/github",
    "active": true
  },
  "redirect_url": "http://127.0.0.1:9/app-created",
  "callback_urls": ["http://127.0.0.1:9/agent-events"],
  "request_oauth_on_install": true,
  "setup_on_update": false,
  "default_permissions": {
    "metadata": "read",
    "pull_requests": "read",
    "checks": "read",
    "issues": "read"
  },
  "default_events": [
    "pull_request",
    "pull_request_review",
    "pull_request_review_comment",
    "issue_comment",
    "check_suite"
  ]
}
```

The two `127.0.0.1:9` addresses are deliberate: nothing listens there, so the browser shows a
connection error and the address bar keeps the query string you need. The values never leave
your machine.

GitHub takes a manifest as a form post. Save this next to `manifest.json` as `create.html`,
open it in a browser signed in to the account that should own the app, paste the manifest
into the box and submit. For an app owned by an organization, the form's address is
`https://github.com/organizations/<org>/settings/apps/new`. The commands below need `gh` and
`jq`.

```html
<form action="https://github.com/settings/apps/new" method="post">
  <textarea name="manifest" rows="20" cols="80"></textarea>
  <button type="submit">Create GitHub App from manifest</button>
</form>
```

Confirm the name on GitHub. The browser then lands on `http://127.0.0.1:9/app-created?code=…`.
Copy the `code` value and, within an hour, exchange it for the app's credentials. This writes
them to a file only you can read, and shows nothing:

```bash
read -rs CODE          # paste the code, press Enter
( umask 077; gh api -X POST "/app-manifests/$CODE/conversions" > app.json )
unset CODE
```

### The five values

```bash
( umask 077; jq -r '
  "GITHUB_EVENTS_APP_ID=\(.id)",
  "GITHUB_EVENTS_PRIVATE_KEY=\"\(.pem | gsub("\n"; "\\n"))\"",
  "GITHUB_EVENTS_WEBHOOK_SECRET=\(.webhook_secret)",
  "GITHUB_EVENTS_CLIENT_ID=\(.client_id)",
  "GITHUB_EVENTS_CLIENT_SECRET=\(.client_secret)"
' app.json >> .env )
jq -r '.html_url' app.json      # the app's page; safe to show
```

Delete `app.json` once the run is over, and delete the app itself from its settings page.

Also in `.env` for a single local process:

```bash
DOMAIN_SERVER=<your public address>
SCHEDULES_SINGLE_PROCESS=true   # lets the redelivery job and the stale-run sweep start
```

In `librechat.yaml`, the block from [the guide](./agent-events.md#3-configure-librechat):
`interface.agentEvents` with `use` and `create` true, and `endpoints.agents.events` with
`enabled: true` and the five references. Start the server.

## The run

`$TOKEN` is the LibreChat access token of a user with the `ADMIN` role, which holds
`access:admin` and `manage:events` by default, and `$PUBLIC` is the public address; both are
in shell variables. Steps 2 to 4 use the admin API, the only way to connect an installation
today. Once the in-app Connections dialog is released, repeat them there as well.

| #   | Do                                                                                                                                                                                                                                                                                                         | Expect                                                                                                                                                                                                                                                                                        |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Open the app's **Advanced** tab on GitHub. The `ping` GitHub sent when the app was created failed, because the server did not have the app's secret yet: choose **Redeliver** on it                                                                                                                        | The redelivered `ping` is answered `202` with `{"code":"ignored","reason":"event"}`. A `401` means the webhook secret did not reach the server; a `404` that events are off; a `503` with `unconfigured` that a credential reference does not resolve                                         |
| 2   | `curl -s -H "Authorization: Bearer $TOKEN" "$PUBLIC/api/admin/events/connections"`                                                                                                                                                                                                                         | `"configured": true`, an empty `connections`, and `ingress` equal to the webhook URL                                                                                                                                                                                                          |
| 3   | `curl -s -X POST -H "Authorization: Bearer $TOKEN" "$PUBLIC/api/admin/events/connections/install"`, open `url`, install on one test repository                                                                                                                                                             | The browser lands on `http://127.0.0.1:9/agent-events?code=…&installation_id=…&setup_action=install&state=…`                                                                                                                                                                                  |
| 4   | Within 10 minutes: `curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d '{"installation":"<installation_id>","state":"<state>","code":"<code>"}' "$PUBLIC/api/admin/events/connections"`                                                                              | `201` with a `conn_…` id, your account's name, `"status": "active"`                                                                                                                                                                                                                           |
| 5   | In the agent builder, save an agent, open **Events**, add a subscription: your connection, "A pull request review is submitted" and "Checks finish on a pull request", instructions, "People with write access", and tick "Let the agent follow pull requests…". Then open **Tool access** and allow tools | The card appears and reads "No event has arrived yet." While the legacy indexes exist the panel also shows "Events cannot start runs on this deployment yet…"                                                                                                                                 |
| 6   | Open a pull request in the test repository from a branch of the same repository (not a fork). Either let the agent open it with its own tools, or open it yourself. In a conversation with the agent, ask it to watch the pull request (`owner/name#number`)                                               | The agent calls `watch` and answers that it is watching; a **Watching owner/name#number** row appears above the composer                                                                                                                                                                      |
| 7   | Submit a review on the pull request (a "Comment" review works on your own pull request)                                                                                                                                                                                                                    | **Advanced** tab: `202` with `{"code":"routed","enqueued":1,"duplicates":0,"skipped":{"watched":1}}`. **(needs the index drop)** The review arrives as a new turn in the watching conversation, with a row naming the review, the pull request and the reviewer. No new conversation starts   |
| 8   | Let a check suite finish on the pull request's head commit (any workflow in the repository)                                                                                                                                                                                                                | `202 routed` for the `check_suite` delivery. **(needs the index drop)** "Checks finished" arrives as another turn in the same conversation                                                                                                                                                    |
| 9   | Submit a review on a second pull request nothing watches                                                                                                                                                                                                                                                   | `202 routed` with `"skipped": {}`. **(needs the index drop)** A new conversation starts under the subscription, and the card reads "Last run finished"                                                                                                                                        |
| 10  | Ask the agent to stop watching (`unwatch`), then submit another review on the first pull request                                                                                                                                                                                                           | The Watching row goes away. **(needs the index drop)** The review starts a new conversation and adds no turn to the old one                                                                                                                                                                   |
| 11  | Stop the server (leave the tunnel up, so GitHub gets a 5xx or no answer), submit a review, check the **Advanced** tab shows the delivery failed with a 5xx or no status, then start the server                                                                                                             | Within about a minute of start the log has `[events] asked GitHub to redeliver failed deliveries`, the **Advanced** tab shows a second attempt for the same delivery marked as a redelivery and answered `202`. **(needs the index drop)** The review arrives as a turn or a new conversation |
| 12  | Suspend the installation on GitHub (its settings page), then resume it                                                                                                                                                                                                                                     | An `installation` delivery each time, answered `200` with `{"code":"installation","state":"suspended"}` then `"active"`; `GET …/connections` shows the same status                                                                                                                            |

Things most likely to differ on real GitHub, since they come from its documentation alone:

- Whether `check_suite` `completed` is delivered to this app for a suite another app (GitHub
  Actions) created, with **Checks: read** only.
- Whether "Issue comment" needs **Issues: read**, or is delivered with **Pull requests: read**
  alone. To find out, remove the Issues permission afterwards and post a comment in the pull
  request's conversation.
- What the tunnel answers while the server is down in step 11. If it answers a 4xx, GitHub
  records a 4xx and the job, by design, never asks for that delivery again.
- The `status_code` GitHub lists for an attempt that got no answer at all.
- Whether GitHub accepts the loopback addresses in the manifest. If it refuses them, use any
  page you control whose address bar you can read, and treat the `code` values as secrets.

## Dropping the legacy indexes for the test

Only on a throwaway database. With the server running:

```js
// mongosh, connected to the test database
db.scheduleruns.dropIndex('scheduleId_1_scheduledFor_1');
db.scheduleruns.dropIndex('scheduleId_1');
```

The next delivery finds them gone and runs; no restart is needed, and the notice in the Events
panel goes away when the panel is reopened. The current release still declares both indexes,
so a restart builds them again and the drop has to be repeated. Once the collection holds
subscription runs, that rebuild can fail on them and leave the scheduler stopped for the
process, which is why this is for a database you will discard, and why the real drop ships
with the release that removes the declarations.
