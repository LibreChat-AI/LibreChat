# Agent runs in their own process

LibreChat can execute agent runs in a second process of the same release. The web process keeps
sign-in, pages and the API; it hands runs to the second process and passes their answers on.
Without `endpoints.agents.host` in `librechat.yaml` everything stays in one process.

This page is about Docker Compose. For Kubernetes see "Agent runs in their own process" in the
[chart's readme](../helm/librechat/readme.md).

## What each process holds

|                | Web process (`api`)                | Run process (`agent-host`)                               |
| -------------- | ---------------------------------- | -------------------------------------------------------- |
| Variables      | `.env`                             | `.env.agent-host`, and the addresses in the Compose file |
| MongoDB login  | `librechat`                        | `agent-host`                                             |
| Login secrets  | yes                                | none                                                     |
| Shared secrets | yes                                | yes                                                      |
| Networks       | default, `agents` and `extraction` | `agents` and `extraction`                                |
| Published port | yes                                | none                                                     |

The login secrets are `JWT_SECRET`, `JWT_REFRESH_SECRET` and the client secrets of the identity
providers. The run process does not start when it finds one of them, `RAG_JWT_SECRET`, the private
key of the code sandbox (`CODEAPI_JWT_PRIVATE_KEY` and its other forms), the mail password or a
service token of a channel in its environment. The web process signs a run in to the RAG API and
the sandbox. The other `CODEAPI_JWT_*` settings go to both processes.

`CREDS_KEY` and `CREDS_IV`, which open stored keys, also stay in the web process. The run process
asks it for the keys of a run and does not start with either of the two.

With `redact` in `filters.messages.pii` every person has a key of their own for the originals of
their messages. It is stored encrypted with `CREDS_KEY`, where the database login of the run process
cannot read it. The run process gets the key of one person only with a message of theirs in which
something was replaced.

For reasoning, files and queued requests that the Responses API keeps, and for the approval of a
paused schedule, the run process can ask for a key that the web process derives from that one. It
gets it for the person of the run only, and it opens no message.

If people connect their own computers for code execution, the variable that `pairing.tokenEnv` names
in `librechat.yaml`, such as `CODE_BRIDGE_ADMIN_TOKEN`, is for the web process alone as well. The run
process asks it for the state of a computer and does not start with that variable.

The shared secrets are `AGENT_HOST_TOKEN` and `AGENT_SIGNING_KEY`.

The database login of the web process can read and write the whole LibreChat database. The one of
the run process has only the rights that runs need, by collection. It reads users without their
passwords, second factors and sessions, and creates or drops no collection and no index. What a run
costs is booked by the web process.

The run process starts from a copy of `node` that its user can start but not read. Linux then does
not let other programs of the same user, such as MCP servers of type `stdio`, read its environment
or memory. A program that you start yourself with `docker compose exec` gets the same environment
without that.

## Linux without Docker

Make the same copy as the image. Repeat after every Node.js update and restart the service,
or the run process stays on the old version.

```sh
sudo install -D -o root -g root -m 0111 "$(command -v node)" /usr/local/libexec/librechat/node
```

The run process reads `LIBRECHAT_ENV_PATH` (default `.env.agent-host`). Some dependencies
also read `.env`. Put the run process's variables only in `/etc/librechat/agent-host.env`
(owned by root, mode `0600`), and give the web process the same `AGENT_HOST_TOKEN` and
`AGENT_SIGNING_KEY`.

Save this as `/etc/systemd/system/librechat-agent-host.service`, using your regular LibreChat
account and installation directory.

```ini
[Unit]
Description=LibreChat run process

[Service]
User=librechat
WorkingDirectory=/opt/librechat
Environment=NODE_ENV=production
EnvironmentFile=/etc/librechat/agent-host.env
ExecStart=/usr/local/libexec/librechat/node api/server/agent-host.js
TimeoutStopSec=75s

[Install]
WantedBy=multi-user.target
```

Run `sudo systemctl daemon-reload` and `sudo systemctl enable --now librechat-agent-host`.

## Set up

The overlay is for `docker-compose.yml` and starts both processes from the image
`ghcr.io/librechat-ai/librechat`. The image `librechat-api` of `deploy-compose.yml` has another
folder layout and does not work with it; the Helm chart can use either. The release has to contain
`api/server/agent-host.js`.

1. Add to `.env`. The passwords are 16 or more letters, digits, `_` or `-`, and each is different.
   `openssl rand -hex 32` makes a suitable value.

   ```dotenv
   LIBRECHAT_IMAGE_TAG=
   AGENT_HOST_TOKEN=
   AGENT_SIGNING_KEY=
   MONGO_ROOT_PASSWORD=
   MONGO_APP_PASSWORD=
   MONGO_AGENT_HOST_PASSWORD=
   REDIS_PASSWORD=
   ```

   `AGENT_SIGNING_KEY` signs what a run hands out and the web process checks later, such as the
   sign-in links of actions. It needs 32 or more characters.

2. Copy `agent-host.env.example` to `.env.agent-host` and fill it in.
   Compose passes `BAN_VIOLATIONS` from `.env` to the run process so queued background
   responses follow the same ban setting as the web process.

3. Add to `librechat.yaml`:

   ```yaml
   endpoints:
     agents:
       host:
         url: http://agent-host:3081
         webUrl: http://api:3080
         tokenFile: /run/secrets/agent-host-token
   ```

   `webUrl` has the port of `PORT` in `.env`.

4. Start:

   ```sh
   docker compose -f docker-compose.yml -f docker-compose.agent-host.yml up -d
   ```

Keep this order: `librechat.yaml` first, then the start. The web process builds what the run process
needs in the database, and only when it starts with `host` in its configuration. `up -d` does not
restart a running container when only `librechat.yaml` changed, so after a later change to it
restart both:

```sh
docker compose -f docker-compose.yml -f docker-compose.agent-host.yml restart api agent-host
```

## MCP servers of type `stdio`

With `MCP_PROGRAMS=1` they run in the [program service](mcp-programs.md) for both processes, and this
section does not apply.

The run process starts the programs of these servers, also for tool lists and MCP Apps. The web
process starts none and reaches them through the run process.

- Files that a program needs have to be mounted into `agent-host`. The image has `node`, `npx`,
  `uvx` and `python3`; another command has to be added to it.
- Variables that `librechat.yaml` names for such a server have to have the same value in `.env` and
  in `.env.agent-host`. It cannot name one that the run process does not start with, such as
  `JWT_SECRET`.
- The folder of `DEPLOYMENT_PLUGINS_DIR`, if you use one, has to be mounted into both.
  A plugin that reads messages and is missing in `agent-host` counts as a failed check there.
- `DEPLOYMENT_PLUGIN_HOOKS` has to have the same value in `.env` and in `.env.agent-host`. Agents
  run in `agent-host`, so without it there the hooks of plugins check no tool call.
- With every run the run process compares its plugins, their hooks and `agentPlugins.onGuardFailure`
  with those of the web process, and writes an error to its log when they differ. The programs
  behind the hooks are not compared. With `agentPlugins.requireGuards: true` in either process such
  runs are not started. A direct API call gets a 503 at once. A new chat message is sent again for a
  short while. Scheduled, event, queued and background work is tried again for as long as
  `startWithinMinutes` allows.
- `agentPlugins.requireGuards` finds a setup that is wrong or outdated. An `agent-host` of a release
  that does not know the setting compares nothing, so update it before you rely on the setting.
- If you limit the memory of `agent-host`, count these programs, of all users.
- When the run process restarts, its programs end, and the web process connects to them again.

Two optional settings of `endpoints.agents.host`, in milliseconds:

- `programPingMs` (15000): how often each side of a program's connection says that it is there. A
  proxy of your own between the two processes has to allow a quiet connection for longer than this,
  and must not buffer the responses of `/api/agents/programs`. For nginx nothing has to be set.
- `programIdleMs` (45000): when one side is not heard for this long, the connection and the program
  end. It has to be at least twice `programPingMs`, or neither process starts.

Both processes call remote A2A agents: variables that `librechat.yaml` names for them have to be in
both files.

## Recording what answers cost

The run process has the web process record what an answer cost, and tries again while that fails. Two
optional settings of `endpoints.agents.host`, in milliseconds, at most 300000 each:

- `chargeAwayMs` (180000): how long it goes on while the web process does not answer. Keep it longer
  than a restart of the web process: up to 60 seconds to stop, and its start.
- `chargeFailedMs` (30000): how long it goes on once the web process has answered that it could not
  record it. The end of the answer waits for this.

After that the cost is not recorded, and the log of the run process has the amounts.

## The database logins

`mongodb-logins` runs before the two processes on every start. It creates the logins `root`,
`librechat` and `agent-host`, also in a database that was used without a login so far, and applies
changed passwords of the last two. The password of `root` stays the first one; change it in
MongoDB, then in `.env`.

It also gives `agent-host` the rights that this release needs, so an update needs no step of its
own. They are for the default names of the checkpoint collections: leave
`checkpointCollectionName` and `checkpointWritesCollectionName` out of `librechat.yaml`.

When MongoDB refuses the run process a command, its log names the command and the collection once.

To go back to one process, remove `host` from `librechat.yaml` and start without the overlay. The
data stays; `docker-compose.yml` alone runs MongoDB without a login again.

`docker-compose.mongo-replica.yml` cannot be combined with this overlay, because a replica set with
logins also needs a key file.

### With another MongoDB

For a MongoDB outside these Compose files, create the login yourself. This prints its rights:

```sh
docker run --rm ghcr.io/librechat-ai/librechat:<tag> npm run --silent agent-host:rights -- LibreChat > rights.json
```

`LibreChat` is the name of the database. If `librechat.yaml` renames the checkpoint collections,
replace `agent_checkpoints` and `agent_checkpoint_writes` in the file with those names. Then, in
`mongosh` as an administrator, in the directory of the file:

```js
use admin
const privileges = JSON.parse(fs.readFileSync("rights.json", "utf8"))
db.createRole({ role: "agent-host", privileges, roles: [] })
db.createUser({ user: "agent-host", pwd: passwordPrompt(), roles: ["agent-host"] })
```

Among the rights is `listCollections`, with which the run process checks the view that it reads users
through.

The web process keeps the view `run_users` up to date, which `readWrite` does not cover. Unless its
login has `dbAdmin`, `dbOwner` or `root`, give it that right as well, here for a login `librechat`:

```js
db.createRole({
  role: 'run-users-view',
  privileges: [{ resource: { db: 'LibreChat', collection: 'run_users' }, actions: ['collMod'] }],
  roles: [],
});
db.grantRolesToUser('librechat', ['run-users-view']);
```

Before each update, print the rights with the new tag and apply them with
`db.updateRole("agent-host", { privileges })`, before the new run process starts.

**Amazon DocumentDB 5 and older** have no views, through which the run process otherwise reads
users. The login then also needs `find` on `users`, and the run process can read password hashes
and second factors. Use a database with views if it should not.

## Stopping and updating

On `docker compose stop` the run process takes no new runs and finishes or saves its own within 60
seconds. Both processes have to run the same release. Update them together with
`docker compose pull` and `up -d`. If `mcpServers` changed, a run process that starts before the
new web process knows only the old servers until the web process is up.

Some releases change what the web process sends with a run. While only one of the two processes is
updated, the run process then refuses runs before anything starts. A chat message waits in the
browser and is sent again by itself for up to two minutes. API requests get a 503 with `Retry-After`.

### Runs that wait

Scheduled runs, runs of events, messages queued in a chat and background responses wait while it is
certain that they have not started: no connection to the run process could be made, it was not ready
yet, or it runs another release. They are tried again, after a few seconds at first and once or twice
a minute later, and start when a run process takes them. Meanwhile the chat and the run history show
"Waiting", and a queued message or a background response can be cancelled.

- `startWithinMinutes` (60, at most 720) in `endpoints.agents.host` is how long they wait. After that
  a scheduled run or an event counts as missed, "Not started in time", and a background response ends
  as failed with the code `not_started_in_time`. An earlier latest start of a schedule or of
  events applies as well. With 0 nothing waits, and a run is given up after a few seconds.
- A run whose connection broke after it was sent may have started. It does not wait in this way.
- If the web process was stopped too, a run whose time ended more than five minutes ago is given up
  when it is back, and does not start late.
- While it waits, a scheduled run keeps its place among the runs that may go at the same time.

**When you update from a release without this setting,** queued runs wait for up to 60 minutes instead
of being given up after a few seconds. A web process of the older release goes on giving up early
until it is updated too.

## Health and metrics

`/livez` answers as soon as the run process listens. `/readyz` also needs Redis, the indexes that the
web process builds and a view `run_users` that leaves out all that this release leaves out. It
returns 503 during shutdown. While an index, the view or a right is missing, the log of the run
process names it. If it stays that way, restart the web process: it builds them only when it starts
with `host` in `librechat.yaml`. With `server.readiness.checks.database: true` in `librechat.yaml`,
`/readyz` also returns 503 while the database does not answer. `/metrics` needs `METRICS_SECRET` in
`.env.agent-host` and a scraper on the `agents` network that sends it as a bearer token.
