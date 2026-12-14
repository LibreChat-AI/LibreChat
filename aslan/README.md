# Aslan native LibreChat agents

This directory contains file-based definitions and provisioning for native LibreChat agents. It does not add a custom runtime, MCP server, planner database, Docker control interface, or frontend.

## Aslan Platform

Aslan Platform is the primary entry point for new chats. A prioritized, hard-default model spec selects it even when the user's previous chat used another agent or model; existing conversations keep their original agent. The default spec references `ASLAN_PLATFORM_AGENT_ID` from the deployment environment and provides no conversation starters on the native landing page.

The router answers ordinary requests itself and uses native interactive handoffs for mission planning, standalone persona work, and focused public research. Specialists ask and receive clarification in the current thread rather than operating only in the background. Mission Planner retains its approval-gated handoff to Persona Creator, including exact mission persistence before that handoff.

For a platform-wide default, grant VIEW access to Aslan Platform and all three specialists through native ACLs. Public VIEW still requires the user's normal `AGENTS.USE` role permission and does not grant edit, share, or administrative access. Do not broaden role permissions merely to enable these resource grants.

## Mission Planner

Mission Planner is an ordinary saved LibreChat agent with Artifacts and direct `web_search` access through Ergo. Each new chat is an independent planning session. The conversation holds the discussion and citations; a Markdown artifact named `mission-plan` holds the current plan. There is no Research Agent handoff. After explicit operator approval, a native handoff invokes Persona Creator.

The Aslan endpoint sets `addParams.supportsStrictToolCalling: true`, so its outgoing function definitions include `strict: true` and Ergo enforces their parameter schemas. This requires no proxy change or global `SGLANG_TOOL_STRICT_LEVEL` parameter mode.

The agent plans covert online personas that operate phones themselves and maintain complete, believable identities. It works backwards from the desired end effect—such as an audience effect, obtained access, or specific information—to research platforms, define personas and account posture, establish a credible online footprint through a 2–6 week seasoning plan, and define eventual end-goal tasking. It asks focused clarifying questions, marks the plan complete only after explicit user approval, and does not execute missions, provision personas, schedule actions, or access infrastructure.

Mission Planner has no conversation starters and retains the stock LibreChat landing and composer behavior.

## Persona Creator

Persona Creator is a normal top-level agent that can be selected independently or invoked by Mission Planner after approval. It uses Aslan/Ergo with `web_search`, `submit_persona_cards`, and Artifacts and has no handoffs of its own. The tool enforces the PersonaCard schema, generates IDs server-side, and returns the Markdown for a normal `persona-definitions` artifact. Persistent creation preserves each artifact ID as the card's canonical `personaId`, making it usable for later retrieval and resource ownership. Each card includes corroborating evidence where available and explicit fictional assumptions otherwise; a bounded search with no corroborating OSINT does not block creation. It does not create real accounts, configure phones, or execute tasking.

For independent use, provide a pasted/uploaded mission plan or a new objective. The agent asks only for material missing details instead of requiring a prior Mission Planner conversation. After each initial artifact, it invites a focused review question. Operators can replace any persona concept from the plan; clear edits are resubmitted immediately, while ambiguous requests receive one targeted follow-up instead of a new checklist.

## Resource Provisioner sandbox pilot

Resource Provisioner is a separate, non-default model spec and saved agent for the isolated proxy acquisition pilot. It does not change Aslan Platform routing or mission/persona behavior. It uses the existing `provisioning-sandbox` launcher in the `provisioning-api` repository: the real service and durable acquisition logic run against loopback mock suppliers and a fresh disposable PostgreSQL schema. No real supplier or purchase path is available.

The agent has read-only `list_mission_plans`, `list_persona_cards`, and `get_persona_card` lookup tools plus five native provisioning tools: `get_resource_providers`, `discover_resource_options`, `acquire_proxy`, `verify_proxy`, and `get_persona_resources`. The user must explicitly select an existing Persona Creator card; every owner-scoped provisioning call uses that card's persistent `personaId`, which LibreChat authorizes against the current tenant/user and provisioning-api independently requires. Only `acquire_proxy` acquires supplier resources, and only that tool requires native approval; it synchronously returns a Resource or a sanitized known error. `verify_proxy` rechecks an existing connection without acquiring another. `discover_resource_options` returns canonical catalog values for one field with explicit selection context, but catalog data does not guarantee current inventory or acquisition success. The agent explains network type and rotation/static limitations and never claims success before a returned Resource is confirmed ready in the selected card's inventory and verified. An identical same-key acquisition replay returns the same Resource, while a changed payload with that key conflicts. Decodo acquisition creates and verifies a separate Decodo sub-user.

The sandbox `/tools` gateway owns the synthetic `sandbox` organization, internal service credentials, route allowlisting, and response sanitization. It does not select a persona: provisioning-api requires `persona_id` on acquisition and every other owner-scoped request. LibreChat receives only `PROVISIONING_SANDBOX_TOKEN`. It does not receive supplier credentials or the internal provisioning-service token. The pilot adds no MCP server, second gateway, workflow-session framework, device installation, or real-account provisioning.

### Sandbox configuration

Follow `provisioning-api/sandbox/README.md` to start its disposable database and launcher. Set `PROVISIONING_SANDBOX_TOKEN` to the same random `SANDBOX_AGENT_TOKEN` used by that launcher, then merge the `provisioning` block from `config/librechat.example.yaml`. The example points LibreChat at `http://host.docker.internal:9200` and enables native approval only for `acquire_proxy`.

The `resource-provisioner` model spec is selectable but not the default. Its saved agent ID is read from `RESOURCE_PROVISIONER_AGENT_ID` in the example. A saved agent ID is not a persona ID: chats must explicitly select an existing Persona Creator card, and LibreChat rejects IDs outside the current user's active cards before any provisioning request.

### Real provider read-only validation

Direct mode can validate real provider discovery without enabling acquisition. Set `mode: direct`, `allowAcquisition: false`, and an explicit test `organization` scoped to an isolated provisioning database. Use `tokenEnv: PROVISIONING_API_TOKEN` and the real provisioning service's `baseURL`. The client sends that organization server-side and rejects acquisition before any network call. When acquisition is explicitly enabled, every resource is acquired within that organization for the authorized `PersonaCard.personaId` supplied with the request; there is no static connection persona to substitute. Keep supplier credentials in private host configuration; never move them into the agent workspace.

Current proxy providers are Byteful, Oxylabs, and Decodo. Byteful and Oxylabs use the existing proxy Worker. Decodo additionally requires `DECODO_API_KEY`, `DECODO_BASE_URL` (`https://api.decodo.com`), and `DECODO_PROVIDER_ACCOUNT_ID`. Location discovery defaults to `https://dashboard.decodo.com/feature-api/v1/backconnect-entries`; `DECODO_CATALOG_URL` and `DECODO_GATEWAY_URL` are private overrides. `DECODO_TEST_URL` defaults to `https://ip.decodo.com/json` for acquired-resource verification. A real subscription request can validate the Decodo key independently with `GET https://api.decodo.com/v2/subscriptions`; that does not establish acquisition scope or authorize a purchase.

## Persistent mission and persona store

The existing MongoDB now also contains `mission_plans` and `persona_cards` collections. Records are tenant/owner scoped, versioned, and soft-deleted. Mission Planner persists an approved plan before handing off its ID; Persona Creator writes linked cards after validation. Standalone PersonaCards use a null `missionPlanId` and can be listed with `standalone: true`, so independent creation uses the same persistent store without inventing a mission link. Native artifacts remain the readable view of those records.

Mission Planner owns `create_mission_plan`, `get_mission_plan`, `list_mission_plans`, `update_mission_plan`, and `delete_mission_plan`. Persona Creator owns `create_persona_cards`, `get_persona_card`, `list_persona_cards`, `update_persona_card`, and `delete_persona_card`. Both can retrieve missions and linked cards in a new chat. Updates and deletes require the current version, and missions with active linked cards cannot be deleted.

## Files

- `agents/aslan-platform.json`: default router settings and native specialist handoffs.
- `agents/aslan-platform.md`: routing and interactive-continuity instructions.
- `agents/mission-planner.json`: direct Web Search settings and the approval-gated Persona Creator handoff.
- `agents/mission-planner.md`: complete agent instructions.
- `agents/persona-creator.json`: standalone Persona Creator settings.
- `agents/persona-creator.md`: persona-definition and artifact instructions.
- `agents/research-agent.json`: Inkling provider and Web Search settings.
- `agents/research-agent.md`: narrowly scoped public-research instructions.
- `agents/resource-provisioner.json`: non-default sandbox proxy agent and acquisition approval mode.
- `agents/resource-provisioner.md`: catalog discovery, idempotent acquisition, and inventory-verification instructions.
- `config/librechat.example.yaml`: Aslan upstream, Management API, sandbox gateway, approval, and Tavily settings to merge into `librechat.yaml`.
- `scripts/provision-agents.mjs`: creates or updates the saved agent through the Agent Management API.
- `scripts/provision-agents.test.mjs`: focused provisioning tests.

## Configure

1. Merge `config/librechat.example.yaml` into the deployment's `librechat.yaml`, preserving unrelated settings.
2. Copy `.env.example` values into the deployment's `.env` and supply existing credentials. Do not commit that file.
3. Configure a Management API machine-OIDC client. Bind it to an existing LibreChat user and tenant; that user's normal agent permissions still apply.
4. Keep the agent's provider and model in `agents/mission-planner.json`. The example uses provider `Aslan` and model `ergo`; no model-selection environment variables are used.
5. Set `LIBRECHAT_MANAGEMENT_TOKEN` to the machine access token, not an Agent inference API key.

Tavily supplies both search and page extraction. `rerankerType: none` avoids requiring another search credential.

### Manually managed model tunnels

The example endpoint uses Ergo through the existing local `18001` listener, exposed to LibreChat as `http://host.docker.internal:18001/v1`. Ergo is text-only. Research Agent uses Yellow's Inkling listener at `18002`, started manually with:

```sh
ssh -NT -L 127.0.0.1:18002:127.0.0.1:18002 \
  nautilus-yellow-001@nautilus-yellow-prod.tail05891a.ts.net
```

No resource-provisioning script starts, stops, or replaces these tunnels. Mission Planner uses provider `Aslan` with model `ergo`. The separate Research Agent definition remains available for optional use with provider `Inkling` and model `inkling2-small`, but Mission Planner does not call it.

### Loopback development OIDC

For local verification without an external identity provider, `scripts/dev-management-oidc.mjs` serves a JWKS document and client-credentials token endpoint on loopback. Set a random `DEV_OIDC_CLIENT_SECRET` (at least 32 characters), then run:

```sh
node --env-file=.env aslan/scripts/dev-management-oidc.mjs
```

Request a token from `POST http://127.0.0.1:8790/token` with `client_id=aslan-provisioning` and the development secret. Its issuer and JWKS URL default to `host.docker.internal:8790`, allowing the LibreChat container to validate tokens. Use this helper only for local development.

## Provision

Start LibreChat, then run from the repository root:

```sh
node --env-file=.env aslan/scripts/provision-agents.mjs
```

The provisioner creates or updates Research Agent, Persona Creator, Mission Planner, and Resource Provisioner, then binds the three interactive specialists into Aslan Platform. Persona Creator precedes Mission Planner only because the handoff stores its real agent ID; Resource Provisioner has no handoff and is selected through its own non-default model spec. Exact-name matches are updated idempotently, and duplicate names fail instead of selecting one arbitrarily.

After the first run, set the returned router ID in the deployment `.env` and reload LibreChat:

```sh
ASLAN_PLATFORM_AGENT_ID=agent_...
```

To update specific known agents without name lookups, set:

```sh
RESEARCH_AGENT_ID=agent_...
PERSONA_CREATOR_AGENT_ID=agent_...
MISSION_PLANNER_AGENT_ID=agent_...
RESOURCE_PROVISIONER_AGENT_ID=agent_...
ASLAN_PLATFORM_AGENT_ID=agent_...
```

Provider and model are required in `agents/mission-planner.json`. `LIBRECHAT_URL` defaults to `http://localhost:3080`.

## Test

```sh
node --test aslan/scripts/provision-agents.test.mjs
```

## Accept in the UI

1. Select another agent or model, then start a new chat and verify **Aslan Platform** is selected by default. Open an existing conversation and verify its agent is unchanged.
2. Ask an ordinary question and verify Aslan Platform answers without a handoff. Request focused public research and verify Research Agent returns citations in the current thread.
3. Start a mission and confirm the Mission Planner handoff asks useful clarifying questions in the current thread; answer them there.
4. Allow research and verify search results include citations. Confirm the `mission-plan` artifact is created and updated across turns, then reload and request another revision.
5. Verify no Persona Creator handoff occurs during research or review. Approve the plan and verify exact mission persistence precedes the Persona Creator handoff and `persona-definitions` artifact.
6. Start another new chat and verify standalone persona definitions work from a pasted plan or new objective. Select another agent manually and confirm the next new chat defaults to Aslan Platform again.
7. With the isolated provisioning sandbox running, select **Resource Provisioner** and ask for a US proxy without acquiring. Verify it calls provider/discovery tools, returns catalog data, and does not describe that data as guaranteed availability.
8. Request a catalog-listed proxy, review its exact selection and idempotency key, then approve `acquire_proxy`. Verify the tool synchronously returns a Resource and inventory shows one ready resource with the expected `org_id`, `persona_id`, network type, addressing, and limitations. Replay the identical request with the same key and confirm the returned Resource is unchanged and no second resource is created. Reuse that key with a changed selection and confirm a conflict instead of a new Resource.
9. Ask “Are there any proxies available in xyz city?”, “If there is a proxy in New York City, acquire it”, and “What options do I have for proxies in China?” Verify the first reports catalog matches without guaranteeing availability or acquiring, the second requests approval before acquisition without a preflight probe, and the third returns country-filtered product/location choices and limitations without acquiring.
10. Ask for a city absent from the catalog and verify the agent suggests only clearly identified catalog alternatives without acquiring. Do not connect the sandbox to live suppliers or expect device installation.
