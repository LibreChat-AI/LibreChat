# Agent runs in their own process

LibreChat can execute agent runs in a second process of the same release. The web process keeps
sign-in, pages and the API; it hands runs to the second process and passes their answers on.
Without `endpoints.agents.host` in `librechat.yaml` everything stays in one process.

This page is about Docker Compose. For Kubernetes see "Agent runs in their own process" in the
[chart's readme](../helm/librechat/readme.md).

## What each process holds

|                | Web process (`api`)  | Run process (`agent-host`)                               |
| -------------- | -------------------- | -------------------------------------------------------- |
| Variables      | `.env`               | `.env.agent-host`, and the addresses in the Compose file |
| MongoDB login  | `librechat`          | `agent-host`                                             |
| Login secrets  | yes                  | none                                                     |
| Shared secrets | yes                  | yes                                                      |
| Networks       | default and `agents` | `agents`                                                 |
| Published port | yes                  | none                                                     |

The login secrets are `JWT_SECRET`, `JWT_REFRESH_SECRET` and the client secrets of the identity
providers. The run process does not start when it finds one of them, `RAG_JWT_SECRET`, the private
key of the code sandbox (`CODEAPI_JWT_PRIVATE_KEY` and its other forms), the mail password or a
service token of a channel in its environment. The web process signs a run in to the RAG API and
the sandbox. The other `CODEAPI_JWT_*` settings go to both processes.

`CREDS_KEY` and `CREDS_IV`, which open stored keys, also stay in the web process. The run process
asks it for the keys of a run and does not start with either of the two.

The shared secrets are `AGENT_HOST_TOKEN` and `AGENT_SIGNING_KEY`. Both database logins can read
and write the whole LibreChat database.

## Set up

The overlay is for `docker-compose.yml` and starts both processes from the image
`ghcr.io/librechat-ai/librechat`. The image `librechat-api` of `deploy-compose.yml` has another
folder layout and does not work with it. The release has to contain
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

## The database logins

`mongodb-logins` runs before the two processes on every start. It creates the logins `root`,
`librechat` and `agent-host`, also in a database that was used without a login so far, and applies
changed passwords of the last two. The password of `root` stays the first one; change it in
MongoDB, then in `.env`.

To go back to one process, remove `host` from `librechat.yaml` and start without the overlay. The
data stays; `docker-compose.yml` alone runs MongoDB without a login again.

`docker-compose.mongo-replica.yml` cannot be combined with this overlay, because a replica set with
logins also needs a key file.

## Stopping and updating

On `docker compose stop` the run process takes no new runs and finishes or saves its own within 60
seconds. Both processes have to run the same release. Update them together with
`docker compose pull` and `up -d`. If `mcpServers` changed, a run process that starts before the
new web process knows only the old servers until the web process is up.

## Health and metrics

`/livez` answers as soon as the run process listens. `/readyz` also needs Redis, and returns 503
during shutdown. `/metrics` needs `METRICS_SECRET` in `.env.agent-host` and a scraper on the
`agents` network that sends it as a bearer token.
