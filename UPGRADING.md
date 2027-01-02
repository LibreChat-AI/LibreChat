# Upgrading LibreChat

## Upgrading from v0.8.9

Back up the database and stop every v0.8.9 server and worker before starting
the new version. Running both versions side by side is not supported.

MongoDB 4.4 or newer is required.

`useNewUrlParser` and `useUnifiedTopology` no longer have any effect. LibreChat
ignores them with a warning. Remove them from `MONGO_URI`.

Optional, for the Popular sort in the agent marketplace: if the start log
mentions `AgentFavoriteCountMigration`, run
`npm run migrate:agent-favorite-counts:dry-run`, then
`npm run migrate:agent-favorite-counts`. Until then LibreChat counts favorites
on each page. The warning does not stop the start.

Before going back to v0.8.9, turn off or delete unfinished one-time schedules
and repeating schedules with an end date. When calculating the next run,
v0.8.9 treats a one-time schedule as a yearly one and ignores end dates.

If you go back to v0.8.9 and later upgrade again, check the permissions of
the built-in `USER` and `ADMIN` roles. Permissions that are new in v0.9.0,
such as Projects, return to their defaults.

## Chats keep their start

What the model read at the start of a chat now stays the same, so its answers start
sooner and cost less. Each open chat is read in full once more after the upgrade,
and each chat takes a little more space in the database. There is nothing to do;
`promptCache.stableContext` has no effect any more.

## Deleted memories

A deleted memory is also removed from what chats keep of it. Servers of an earlier
version do not do this, so update all of them, and do not delete memories while old
and new ones run side by side.

If the agent host has a MongoDB login of its own, update its role with what
`npm run --silent agent-host:rights -- <database>` prints. Until then agents there
still change and delete memories, and the log says that a right is missing.

## API keys and tools that create something

This applies to servers with background responses on
(`endpoints.agents.remoteApi.background`).

An agent with the tools for schedules, subscriptions or the Agent Builder can now
use them in a background response of the Responses API and in an A2A task. The
response waits, and nothing is created until the owner of the API key approves it
in the browser, or the time for approvals runs out. An app that does not expect a
response to wait should use an agent without these tools.

A tool that `toolApproval.allow` names exactly, such as `create_schedule`, still
runs without a question. A pattern such as `*` does not count for these tools: in
a background response the owner is asked, and in other API calls the tool is not
offered. `deny` always wins.

If an app serves several people with one key, create that key with "Only chats
this key has taken part in". Such a key is not offered these tools, so the people
who use the app cannot make its owner get these questions.

## Small visuals in answers

Agents and models can draw a small chart, comparison, flow, timeline or
calculator inside an answer. This is on by default and adds about 470 tokens of
instructions to each chat in the browser.

There are two ways to turn it off:

- For everyone: set `endpoints.agents.capabilities` in `librechat.yaml` to a list
  without `visuals`. If your file already has such a list, visuals stay off until
  you add `visuals` to it.
- For one agent: turn off "Small visuals in answers" in its advanced settings.

Visuals that are already in a chat stay visible.

## Accounts whose confirmation mail was not sent

When the confirmation mail of a new account cannot be sent, the account stays,
and the log names it by its user ID. Before, it was deleted and the person saw
an error. Signing in offers to send the mail again. An account that is never
confirmed is still deleted after a week.

## Answers to failed sign-ins and to requests for a mail

Sign-in gives one answer when it fails: status 404 with "Incorrect email or
password." Requests for a mail are answered the same way for every address.
A stopping server finishes the mails it is sending, for up to ten seconds.

## Long chat titles and simultaneous sharing changes

Chat titles sent through the API or imported are cut to 1900 bytes. When several
people change the sharing of one thing at the same moment, a request that waits
too long is answered with status 409 and can be sent again.

## Two-factor codes after outside sign-ins

An account with two-factor on enters its code after signing in through Google,
OpenID, SAML, GitHub, Discord, Facebook or Apple too, in LibreChat and in the
admin panel. Accounts without two-factor notice nothing.

`npm run disable-2fa` lists the accounts of outside providers that have
two-factor on. For somebody who has neither the authenticator app nor a backup
code, `npm run disable-2fa <email>` turns two-factor off and signs the account
out everywhere.

To leave the second step to the provider, set this in `librechat.yaml`:

```yaml
twoFactor:
  externalSignIn: false
```

## Deleting files from File Search and the Code Interpreter

Back up the database and stop all v0.8.9 and v0.9.0 servers and workers
before starting the new version. Older servers can miss file references
created by the new version. Do not run them together.

Clean-up of Code Interpreter and File Search copies is on by default.

To keep clean-up off, set `fileConfig.retainedFileCleanup` to `false` on every
server before the update. While it is `false`, deleting a file with one of those
copies fails, it stays in Trash, and the account that owns it cannot be deleted.
Other files are not affected.

Expired and Trash files that an older version's scheduled clean-up refused wait
once before they are deleted. They wait for the Trash period
(`fileTrashRetentionDays`), at most 30 days. Files whose date has passed and
that no server refused during scheduled clean-up are deleted at the first pass.

Before going back to v0.8.8 or older, finish any interrupted deletions and set
`fileConfig.retainedFileCleanup` to `false`. Those versions cannot read records
left by partly finished deletions. Turning clean-up off alone does not repair
those records.

Without `vectorOwnershipTrackingStart`, File Search files stay protected and are
refused. To delete File Search files, set that date in `librechat.yaml`:

```yaml
fileConfig:
  vectorOwnershipTrackingStart: '2026-12-01T00:00:00Z' # example: use your own time, never one in the future
```

- `vectorOwnershipTrackingStart` is the UTC time from which only v0.8.9 or newer
  servers have written files, so that each upload since then recorded who owns
  the file in the vector store. Use the time the last older server stopped, once
  you no longer plan to roll back below v0.8.9. If you do roll back further,
  move the date to when the last older server stopped again. A time that is too
  early can leave a file's vectors behind; a time in the future is refused.

File Search files also need `RAG_API_URL` to be set. Set these keys in
`librechat.yaml`, because they describe the whole deployment. The server log
says what a refused deletion needs.

Files in File Search whose owners were recorded before that time, or not at all,
stay refused. The server log names the File `_id` of each. For each one:

1. Stop all LibreChat and RAG API processes.
2. In the vector store, delete the vectors of that file record, in every
   namespace, and verify that none remain. Do not delete the vectors of other
   files that share its `file_id`.
3. Run `npm run recover-file-embeddings -- <File _id> <user id> <tenant id or
   --no-tenant> --confirm-offline-vectors-absent`.
4. To delete the account, keep LibreChat stopped, start the RAG API, and run
   `npm run delete-user <email>`. To delete only the file, start LibreChat and
   delete it before it is used in a chat again, because a new search would index
   it again.

## Agent API calls whose model gives no answer

After v0.9.0-rc1, a Chat Completions or Responses call ends with an error when
the model stopped without writing anything. It used to return status 200 with an
empty answer. A plain request now gets status 502, a stream ends with an error,
and a background response ends as `failed`. The code is `model_no_answer`, or
`model_tool_call_failed` if the model could not write a valid tool call.

A program that treats an empty answer as success needs to handle these codes.
The agent may already have used its tools, so sending the request again can
repeat what they did. The plain error carries `x-should-retry: false`, which
stops the automatic retries of the official OpenAI clients. If your client
retries on status 502 and ignores that header, turn its retries off.

## Slack channels and the `users:read` scope

After v0.9.0-rc1, a Slack channel with its own bot token answers only once Slack
has confirmed which app the token belongs to, which needs the bot scope
`users:read`. Apps set up without it are affected, such as those from a manifest
that LibreChat generated before v0.9.0-rc1. Shared workspace apps are not.

An affected channel stops answering and shows **Needs attention** in the agent's
channel list. Add the scope in Slack, before or after the upgrade, and install
the app again: Slack grants a new scope only then. See
[Manage a manual connection](https://www.librechat.ai/docs/features/agent_channels/slack/manual_setup#manage-a-manual-connection).
LibreChat keeps asking Slack, so the channel does not have to be activated again.

## Optional verified email matching for Slack links

To require the Slack and LibreChat accounts to have the same verified email
before they are linked, set `endpoints.agents.channels.requireSlackLinkEmailMatch`
to `true`. Shared workspace apps request `users:read.email` when an administrator
reconnects the workspace. For a dedicated app, update the manifest and reinstall
the app. The setting defaults to `false`, which preserves the current scope
requirements.

## Amazon DocumentDB and secondary reads

As of v0.8.9, conversation saves can use transactions on DocumentDB. A missing
collection can abort the entire save with error 303, even for an update that
matches no documents. With `readPreference=secondaryPreferred`, which the
connection string in the AWS console contains, Mongoose skips automatic
collection and index creation. LibreChat then creates the registered collections
before startup completes, and builds the indexes of collections that are still
empty.

Up to v0.9.0 most indexes were not built with `secondaryPreferred`. A server that
ran like this has to build them once. LibreChat does not do that at the start,
because a build can block a large collection. If indexes are missing, the log
says so about a minute after the start, with their number and the collections. At
a quiet time, run:

```bash
npm run migrate:indexes
# With Docker:
docker compose run --rm --no-deps -w /app api npm run migrate:indexes
```

- The servers can keep running. The command builds one collection after the other
  with `background: true`, so DocumentDB goes on answering meanwhile.
- Until the unique indexes exist, two accounts can have the same address. The
  command names an index that duplicates hold up, with its collection and fields.
  Remove or change the duplicates and run it again. If an index with other options
  is in the way, drop that one first.
- Once their indexes exist, the database removes expired sessions, tokens and
  temporary chats that are still stored.
- It can be run again at any time and builds only what is missing.

To manage them yourself, set `MONGO_AUTO_CREATE=false` or
`MONGO_AUTO_INDEX=false`, and create what is missing before starting the API.
With `MONGO_AUTO_INDEX=false` the log does not mention missing indexes; the
command works all the same. Setting either option to `true` with
`secondaryPreferred` prevents Mongoose from connecting.

## Native-only web search after v0.8.8-rc2

Since v0.8.8-rc3 (#15875), `WEB_SEARCH.USE` authorizes both LibreChat's
external search pipeline and provider-native search. `interface.webSearch: false`
sets that permission to `false` for `USER` and `ADMIN`. Removing the YAML field
preserves the stored denial; it does not restore the default grant.

For native search without LibreChat's external pipeline:

1. Explicitly set `interface.webSearch: true` and restart the API to restore
   `USER` and `ADMIN` grants. This enables both roles, not just the affected user.
   For selective access or custom roles, leave the field unset and enable
   `WEB_SEARCH.USE` only for the intended roles in the permissions editor.
2. Remove only `web_search` from your explicit `endpoints.agents.capabilities`
   list, preserving the other capabilities. Omitting the list restores defaults,
   including external search. This capability does not control native search.
3. In each relevant model specification, keep top-level `webSearch: false` for
   the external tool and `preset.web_search: true` for native search. Keep
   `preset.useResponsesApi: true` for OpenAI-compatible native search.
4. Saved agents use their own model parameters. Enable native Web Search there.
5. Reload the client and verify the effective role permission and provider search
   request. Responses API being enabled alone does not mean search is allowed.

Example fields to merge into an existing configuration:

```yaml
interface:
  webSearch: true # Shared role grant, including native search.
endpoints:
  agents:
    # Preserve your existing list; remove only web_search.
    capabilities: [deferred_tools, execute_code, file_search, artifacts, subagents, actions, context, skills, memory, ask_user_question, tools, chain, ocr]
```

An explicit YAML grant is reapplied on restart. After recovery, remove the field
if the permissions editor should own future role changes. Stored grants and
denials are preserved when the field is absent. No role reset is required.

The composer palette and its pinned chips share the external capability gate in
the updated composer. In v0.8.8, an old pinned Search badge may remain visible after
external search is disabled; the backend still refuses to load that tool (#16673).

## Redis streaming now coalesces deltas by default

Redis-backed streams now batch model and tool-argument deltas in a **25 ms**
window when `STREAM_DELTA_COALESCE_MS` is unset. Explicit `0` keeps per-delta
publication; existing explicit values retain their behavior. In-memory streams
are unchanged, including deployments using `USE_REDIS_STREAMS=false`.

The same window batches durable appends and publications. It reduces Redis
round trips and repeated guard/TTL work, but not Pub/Sub message count at the cost of up to one window of buffering latency and possible loss
of unflushed deltas on process crash. Terminal and non-coalescable barriers still
flush pending batches before proceeding.

Coalescing batches Redis requests, not the subscriber wire format: each event
still publishes as an individually sequenced `chunk` frame. Subscribers from
before batch-frame support can read these publications without a preparatory
configuration change. New subscribers also retain `chunk_batch` decoding for
interoperation with existing opt-in batching producers.

This removes the new default's batch-frame compatibility hazard; it does not
promise compatibility across unrelated generation-protocol changes. If an
existing producer already emits `chunk_batch` frames through explicit opt-in,
keep those producers away from subscribers that predate batch-frame support,
or disable coalescing on those producers before introducing older subscribers.

## Several Slack workspaces on one Slack app (databases from v0.8.9)

Skip this unless Slack was used on v0.8.9 **and** you want to connect a second
workspace to the same Slack app. Everything else, including the workspace you
already have, works without it.

v0.8.9 allowed one active workspace per Slack app and enforced it with a unique
index, `slack_active_app`. Newer versions allow several within one tenant, but an
upgraded database keeps the index. Until it is removed, connecting a second
workspace is refused as already in use.

Upgrade every server first and make sure none still runs v0.8.9 or older: those
rely on the index. The upgraded servers can keep running. Back up the database,
then run from the project root (`/app` in the Docker image), with the deployment's
`MONGO_URI`:

```sh
npm run migrate:slack-workspaces:dry-run
npm run migrate:slack-workspaces -- --writers-upgraded
```

The dry run changes nothing and shows `legacyIndex: true` if the index is still
there. The second command refuses to run without `--writers-upgraded`, which
confirms that no older server is left; it cannot check that itself. It records
which tenant owns each Slack app, then removes only `slack_active_app`. Running it
again is harmless. Do not start an older server on this database afterwards.

## Shared agents with MCP servers created in the UI (agents from v0.8.9 and earlier)

You need this if a shared agent uses an MCP server created in the UI. Servers from
`librechat.yaml` keep working without it. The server logs a warning at startup
until the migration has run, also when agents only use servers from that file.

An agent now passes a server on only while its owner can use that server. To check
this, the agent has to record exactly which server it means and not only its name.
Agents saved by earlier versions hold only the name. The migration looks up the
server, checks the owner's access and adds the record, called a grant.

Without a grant, LibreChat cannot tell that the owner may share the server, so it
does not pass it on. People who reach such a server only through a shared agent,
admins included, cannot use it until you run this migration. An agent with no
other MCP tools stops with "configured to use MCP tools, but none are available".
Saving the agent again does not fix it.

Upgrade every server first, then back up the database. The servers can keep
running. From the project root (`/app` in the Docker image), with the
deployment's `MONGO_URI`:

```sh
npm run migrate:agent-mcp-grants:dry-run
npm run migrate:agent-mcp-grants
```

The dry run changes nothing. It shows how many agents get a grant and how many
are left with a server their owner cannot use, with up to 20 agent ids for each
(add `-- --max-ids=200` for more). For the agents that are left, give the owner
access to the server and run the migration again. Running it again is harmless.

The script does not read `librechat.yaml`. It lists agents that name a server it
cannot find separately: a server defined in that file needs nothing, and a deleted
one stays unavailable.

## Tenant index migration (v0.8.7 and earlier databases)

Upgrading an existing database can log `Index build failed` for User, Role,
Preset, AccessRole, MCPServer, AgentCategory, Message, or Conversation. Older
unique indexes (for example `email_1` or `name_1`) conflict with current non-unique
indexes of the same name. Tenant-scoped compound indexes now enforce uniqueness.
This also affects single-tenant deployments. See #15759 (successor to #14826).

The tenant-index migration is an explicit maintenance command; startup does not
run it automatically. Use the updated code/image containing this command. For a
source checkout, install dependencies and build the packages first (`npm run
build:packages`).

1. Back up MongoDB and stop all LibreChat API replicas and workers that write to
   the database. Keep MongoDB available throughout the migration.
2. Preview known legacy unique indexes using the deployment's `MONGO_URI` and
   connection settings from `.env`:

   ```sh
   npm run migrate:tenant-indexes:dry-run
   ```

3. Apply the migration:

   ```sh
   npm run migrate:tenant-indexes
   ```

   With Docker Compose, stop the API and run a one-off container from the updated
   image while MongoDB remains running. Use the same Compose file flags as your
   deployment (for example, `docker compose -f deploy-compose.yml`). Set the
   working directory to `/app`, where the root npm scripts live; the production
   API image otherwise defaults to `/app/api`:

   ```sh
   docker compose stop api
   docker compose run --rm --no-deps -w /app api npm run migrate:tenant-indexes:dry-run
   docker compose run --rm --no-deps -w /app api npm run migrate:tenant-indexes
   docker compose up -d api
   ```

4. Restart writers only after the command exits successfully (status 0). Verify
   that startup no longer reports these index conflicts.

The command first builds tenant-scoped unique indexes, then drops only known
superseded unique indexes, and explicitly creates current schema indexes for the
affected collections. It preserves custom indexes and current non-unique indexes;
it does not delete documents or use `syncIndexes`/`dropIndexes`. Automatic index
creation is disabled in the maintenance process to prevent races, even when the
server normally enables it. Current indexes are explicitly built even if the
server uses `MONGO_AUTO_INDEX=false`.

The dry run only lists removals: it does not validate replacement builds, database
permissions, or duplicate data. Any listing, dropping, or building error makes
the apply command fail. If replacement creation fails (for example due to
existing duplicates or unsupported database index options), no old constraints
have been dropped. Keep writers stopped, correct the reported problem, and rerun.
A later failure can leave a partial migration; rerunning safely completes it.
Index builds may take time on large collections. Do not drop all indexes to
resolve a failure.

### MCP name reservations

The original durable reservation implementation omitted persisted tenant identity.
The corrected release stores `tenantId` and uses a unique `{ name, tenantId }` index.
Existing tenantless reservations remain global tombstones because their original
ownership cannot be recovered safely. Never delete or reassign them.

For deployments that need to keep chat available, use the targeted migration below
instead of the broad offline tenant-index migration. It touches only `mcpnames`:
no document rewrites, no changes to other collections, and no startup flag.

1. Back up the database and rehearse against the same DocumentDB engine/version.
   Tests cover real MongoDB; a dry run is not a DocumentDB compatibility test.
2. Temporarily reject MCP creation/deletion and account-erasure requests at your
   deployment edge (including base-path aliases). Upstream routes include
   `POST /api/mcp/servers`, `DELETE /api/mcp/servers/:serverName`, and
   `DELETE /api/user/delete`. Also pause CLI/admin/background erasure and any
   direct reservation writers; audit fork-specific paths. Let already admitted
   operations finish. This is an operational gate, not a built-in application toggle.
   Leave chat, reads and ordinary API traffic running.
3. Roll every API replica and other writer onto this corrected release while
   keeping the gate closed. Verify image digests and terminate/drain old processes,
   jobs and scripts. Do not rely on a rolling deployment having merely started.
   Avoid rollback or automatic scale-up onto old images during this procedure.
4. From a single maintenance container using the updated image, the deployment's
   writer `MONGO_URI`, credentials and TLS settings, run from `/app`:

   ```sh
   npm run migrate:mcp-reservations:dry-run
   npm run migrate:mcp-reservations -- --writers-upgraded
   ```

   The acknowledgement asserts that **all writers** now persist tenant identity
   and honor legacy tombstones; the command cannot discover or fence old replicas.
   Do not use it to skip the preceding rollout. Automatic model index creation is
   disabled in the maintenance process. Index operations run serially and use the
   existing DocumentDB index-build retry/polling helper. Run only one migrator.
5. Require exit status zero. Inspect `db.mcpnames.getIndexes()`: the full unique
   `name_1_tenantId_1` index must exist and the legacy `name_1` must be absent.
   Test cross-tenant same-title creation and single/bulk deletion in staging,
   then remove the temporary gate. Keep all writers on the corrected code.

The command builds and verifies the compound constraint **before** dropping the
old global constraint. It preserves custom indexes and legacy documents. The dry
run only reports index presence; it does not build indexes or validate permissions.
If a build fails, the old constraint remains. If dropping fails, both constraints
may remain; leave the gate closed and rerun after resolving the error. A completed
run is idempotent. Database index builds may still consume resources or briefly
block operations, depending on the engine; this avoids an API shutdown, not every
possible latency spike. Do not use the broad migration on a live database.

The original offline procedure remains available when all writers can be stopped:
`npm run migrate:tenant-indexes`. It also covers collections beyond `mcpnames`.

### Repairing duplicate roles, system grants, and agent categories

A failed unique-index build can leave legacy duplicate authorization/configuration
records. Updating the application does not remove those records or repair the
missing constraint. The corrected grant revocation removes every matching grant
in the exact requested tenant/platform scope, even before the index is repaired.
It does not revoke grants for a different tenant or remove platform grants when
revoking a tenant grant. Deploy the correction to every API replica first.

Use the targeted repair below for `systemgrants`, `roles`, and `agentcategories`.
It does **not** repair files, messages, MCP names, or all tenant indexes. It runs
only when invoked explicitly, never at startup.

1. Take a database snapshot and rehearse on a restored copy using the deployment's
   actual DocumentDB engine/version. Local regression tests use real MongoDB;
   they do not establish DocumentDB compatibility. Check archive, CRUD, aggregate,
   and index-build privileges before the production window. Inspect which regional
   deployments share a database; run once per independent writer database, not
   once per API region connected to the same database.
2. From one maintenance container with the corrected image, the writer `MONGO_URI`
   and the deployment's TLS settings, run from `/app`:

   ```sh
   node config/repair-authorization-duplicates.js --dry-run
   ```

   Preview is also the default for `node config/repair-authorization-duplicates.js`. Output contains
   aggregate counts and index status only. Conflicting settings produce exit code
   2 in preview; operational failures produce exit code 1. A live preview is not
   a consistent snapshot and is not permission or index-build validation.

3. Gate and drain **all writes to these three collections**, including admin grant
   changes, role creation/edit/rename/deletion and their grant cascades, category
   changes, tenant onboarding/seeding, account/group erasure and maintenance
   scripts. Audit fork-specific writers. Freeze rollouts, restarts and automatic
   scale-up that could run `initializeRoles`, `seedSystemGrants` or
   `ensureDefaultCategories`. Role reads can create a missing built-in role:
   existing chat can continue only when its role records already exist. Gate new
   tenant provisioning and requests that would create missing roles as well.
   This is a deployment-controlled gate; there is no built-in maintenance toggle.
   Blocking only `/api/admin/grants` is insufficient. If the deployment cannot
   isolate these writers, stop writers for the repair instead of assuming a safe
   online migration. Reads and unrelated message/chat writes need not be stopped.
4. Run one migrator, keeping the gate closed until every index is verified:

   ```sh
   node config/repair-authorization-duplicates.js --apply --writers-paused
   ```

   `--writers-paused` acknowledges the operational gate; it does not enforce it.
   The command inspects all three collections before cleanup and refuses conflicting
   records. It retains the lowest `_id` in each equivalent group without modifying
   it, archives every complete removed record in `authorization_duplicate_archive`,
   then deletes the duplicate. Role/category settings and unknown fields must agree;
   only `_id`, `__v`, `createdAt`, and `updatedAt` are ignored for comparison. Grants
   also ignore `grantedAt` and `grantedBy` provenance, which the archive preserves;
   different `expiresAt` values or tenant-field representations are conflicts.
   No permissions are unioned and no tenant is reassigned. Conflict resolution
   requires a separate reviewed decision; do not simply keep the most permissive
   role or restore every archived grant.

5. Require exit zero and all three `uniqueIndex` values to be true. Verify full,
   non-sparse, non-partial unique indexes on `(principalType, principalId,
capability, tenantId)`, `(name, tenantId)`, and `(value, tenantId)` respectively.
   The repair requests background index builds serially and drops no existing/custom
   indexes. Amazon DocumentDB defaults to foreground builds; background builds
   allow reads to continue ([AWS index creation guidance](https://docs.aws.amazon.com/documentdb/latest/devguide/index-creation.html)).
   Rehearse and watch database load/latency; background does not mean zero impact.
   Re-run preview, verify zero duplicate groups, smoke-test grant/revoke plus role
   and category operations in staging, then reopen the affected writes.

Every removal is archived with majority acknowledgement and read back before
source deletion. Keep that collection access-restricted with the source data;
there is no TTL or automatic restore. A database snapshot is still required.
A failed/interrupted run may have archived/deleted some records or built some
indexes. Keep the gate closed and rerun preview before resuming apply. The archive
is idempotent; an existing archive that differs from its source blocks deletion.

Apply takes a single-migrator lock in `authorization_repair_locks`. A hard-killed
process leaves the `authorization` lock in place intentionally. Before removing
that lock manually, verify the previous process and its database operations have
finished; do not expire or steal it while an index build may still be running.
Duplicate scans use no disk spill, a 60-second server timeout, and a 1,000-record
per-group bound. Oversized/slow scans fail rather than performing an unbounded
repair. These bounds are maintenance-library options, not request-path settings.
