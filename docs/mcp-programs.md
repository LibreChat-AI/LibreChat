# MCP servers that are programs (`type: stdio`)

An MCP server with a `command` is a program that LibreChat starts and talks to. It runs inside the
LibreChat container, or with [`endpoints.agents.host`](agent-host.md) in the agent host. The Compose
files and the Helm chart can run all of them in a container of their own instead, the program service.
Its image is LibreChat's own, so `node`, `npx` and `uvx` are there. `python3` is too, except in the image
of `deploy-compose.yml` (`librechat-api`, `librechat-dev-api`).

Servers with a `url` are not affected.

This page is about Docker Compose. For Kubernetes see "MCP programs in their own pod" in the
[chart's readme](../helm/librechat/readme.md).

## Turning it on

```sh
echo 'MCP_PROGRAMS=1' >> .env
docker compose up -d
```

LibreChat then starts no program itself, also not while the service is away. The servers show as not
connected, and come back with their next use. To go back, remove the line and run `docker compose up -d
--remove-orphans`.

The service is off unless you turn it on. A later release will turn it on by default in the Compose
files. Until you decide, LibreChat writes a line to its log at each start for every server that uses a
folder or an address of its own container, with what to do about it. `MCP_PROGRAMS=0` keeps the programs
where they are, also after that release, and ends these lines.

## What a program has there

- **A user and a folder of its own.** The folder is its home and its working directory, and `npx` and
  `uvx` keep their downloads in it. A server whose settings hold a value of the person (`{{...}}`)
  gets one for each person. That one is deleted 24 hours after its last use, with everything that the
  program stored there. If such a server keeps a sign-in or data of its own in its home folder, raise
  `MCP_PROGRAMS_KEEP_HOURS`, for example to `720` for 30 days. The folders of the other servers stay in
  the volume `mcp-programs-data`.
- **The variables in its `env`,** and `PATH`, `HOME`, `TMPDIR`, `USER` and `LOGNAME`. Put secrets into
  `env` and not into `args`: a command line can be read by every program in the container.
- **The internet,** and services of the Docker host as `host.docker.internal`. The container shares no
  network with LibreChat and its databases.

## What it needs from you

| The program uses                | Add to `mcp-programs` in `docker-compose.override.yml`                                                                                         |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Files or a script of yours      | The folder under `volumes`, at the path that the settings name. Its group has to be `GID` (or `MCP_PROGRAMS_GROUP`) and may write where needed |
| Another container by its name   | A network that both are in, under `networks`. Keep `mcp-programs` in the list                                                                  |
| LibreChat itself on `localhost` | Nothing here. Name its public address instead                                                                                                  |
| A command from your own image   | `image`, here and for `mcp-programs-init`                                                                                                      |
| An Agent Plugin's folder        | The plugin folder under `volumes`, at the same path as in `api`                                                                                |

```yaml
services:
  mcp-programs:
    volumes:
      - ./documents:/documents
    networks: [mcp-programs, databases]
```

## Settings

Variables in `.env`:

| Setting                   | Default                         | Meaning                                                          |
| ------------------------- | ------------------------------- | ---------------------------------------------------------------- |
| `MCP_PROGRAMS`            | not set, which is off           | `1` starts the service and uses it, `0` keeps it off             |
| `MCP_PROGRAMS_KEEP_HOURS` | `24`                            | Hours after which the folder of a person is deleted              |
| `MCP_PROGRAMS_GROUP`      | `GID`                           | Group that every program is in, for folders that you add         |
| `MCP_PROGRAMS_URL`        | `unix:/run/mcp-programs/socket` | Address of the service: a socket, or `http://` and host and port |
| `MCP_PROGRAMS_TOKEN_FILE` | `/run/mcp-programs-token/token` | File with the token that LibreChat sends                         |

The last two can also be set in `librechat.yaml`, which wins. They are read when LibreChat starts.

```yaml
mcpSettings:
  programs:
    url: unix:/run/mcp-programs/socket
    tokenFile: /run/mcp-programs-token/token
    # How often each side of a program's connection says that it is there.
    pingMs: 15000
    # After this long without the other side the program ends. At least twice pingMs.
    idleMs: 45000
```

The Compose files create the token on the first start. LibreChat gets the token, and the service only
its SHA-256. Who has the token can run any command in the container of the programs.

## Memory and disk

The service itself needs about 75 MB. The programs need what they need inside LibreChat: a server
started with `npx` or `uvx` takes 130 to 300 MB, of which the server is 30 to 70 MB and the rest is
`npx` or `uvx`, which stays running. There is no limit by default, because some programs start a
browser. Set `mem_limit` in `docker-compose.override.yml` if you want one.

Docker does not limit the size of a volume. An `npx` server takes 50 to 100 MB in it, for each person
if it has values of theirs. A command that is installed in the image takes nothing.

## Without Compose

`packages/api/dist/program-service.cjs` is the service. `provision` as its argument creates the token.

| Variable                     | Default                               | Meaning                                       |
| ---------------------------- | ------------------------------------- | --------------------------------------------- |
| `MCP_PROGRAMS_LISTEN`        | `/run/mcp-programs/socket`            | Path of a socket, or `port` or `host:port`    |
| `MCP_PROGRAMS_FOLDER`        | `/programs`                           | Where the folders of the programs are created |
| `MCP_PROGRAMS_TOKEN_FILE`    | `/run/mcp-programs-token/token`       | Written by `provision`                        |
| `MCP_PROGRAMS_VERIFIER_FILE` | `/run/mcp-programs-verifier/verifier` | The SHA-256 of the token, for the service     |

Each program gets a user of its own only if the service is started as `root` with the capabilities in
the Compose files. Otherwise all programs run as the user of the service, which it says at its start.
