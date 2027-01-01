# Unattended MCP support

Scheduled chats validate the selected agent and its accessible graph agents before creation,
when enabling or changing the agent, and before each automatic or manual dispatch.
The check uses the persisted user document and plugin credentials, with temporary
user connections that are disposed afterwards. It does not borrow a browser session
or replace a live interactive connection. Graph agents are loaded in breadth-first
batches, and private children are skipped with the same VIEW rule as a live run.
Enabled spawn-agent members are included when the endpoint grants that capability.
The effective endpoint must grant the tools capability. Tool discovery uses the configured
per-admission concurrency (one to ten, default three), must complete, and must contain all
explicitly selected tools; wildcard selections require a nonempty catalog. Request disconnects
and scheduler shutdown cancel connection setup and discovery without advancing the occurrence.
Readiness admissions use a separate bounded pool and complete before a durable generation
slot is reserved, so slow MCP servers cannot consume generation capacity or block later
healthy occurrences from being considered.

Supported authentication is determined by a successful unattended connection:

- Static server credentials and anonymous servers.
- Persisted custom user variables, including API keys.
- Stored MCP OAuth credentials that can connect or refresh without user interaction.

Browser-only credentials, interactive OpenID bearer/OBO sources, missing user
variables, and OAuth grants needing renewed consent cannot be assumed available.
An OBO server with nowhere to take the owner's token from (background sign-in is off for
`automations`, or the owner does not use OpenID, and there is no host-owned renewable
upstream-token provider) reports `mcp_configuration_missing` with
`detail: 'unattended_auth_required'` (a backward-compatible subtype); reconnecting in a
browser cannot make it ready. The operator must turn on background sign-in for `automations`
or configure a properly authorized unattended provider, or the owner must remove the server
from the agent.
Where background sign-in is on and an OpenID owner has none stored, the server reports
`mcp_reauth_required` instead, and a refused write answers `skipped: 'sign_in_required'`, as
Run Now does. A server that takes the user's OpenID token as its bearer needs a host bearer
adapter; a stored sign-in does not make it ready. Other servers with missing user
credentials can be reconnected or configured in an interactive agent chat.
A browser connection alone does not prove readiness; enabling always reruns
the unattended check.

`mcp_reauth_required`, `mcp_configuration_missing`, and `mcp_permission_denied`
stop a scheduled occurrence and disable the schedule immediately. The permission status tells the owner that an administrator must
restore MCP use access. `mcp_unavailable` counts
toward the existing configured consecutive-failure threshold. Credential-store and
configuration-store outages are transient; they must never be treated as proof of missing credentials.
Failure records contain only server names and resolution statuses, never exception
messages or OAuth URLs. Successful dispatch records also retain the server outcomes.

### A start, an end and a number of runs

A repeating schedule may name `startsAt`, `endsAt` and `maxRuns`. `nextRunOf` (`cadence.ts`) is
the one place that works out its next run from them.

- `runsUsed` counts the runs handed over to start, whatever became of them. Skipped, missed and
  manual runs are not counted. It is not `runCount`, which counts successful runs, manual ones
  included.
- `takeRun` alone raises it, by one conditional write right before the hand-over. It needs the
  claim, a count below `maxRuns`, and an occurrence that is not in `runsUsedFor`, the latest ones
  counted. So a retry adds nothing, and a crash can cost a run but never add one.
- `returnRun` gives one back by the same mark, once: for a run that was missed or refused, that
  ended as skipped because the balance ran out, or whose hand-over failed for certain. Where that
  is unclear the run may have begun, and counts.
- After the last run none is planned, and that run's outcome finishes the schedule. One given
  back is planned again by the engine's sweep.
- A server of v0.9.0 knows neither a start nor a number. It claims nothing before `retryAt`,
  which holds the start, or a date far ahead where there is a number (`heldUntil`). That covers
  the moment of an update, not running both for long: when someone decides there about a run that
  waits for an MCP server, it clears `retryAt` and may start that run uncounted.

### A server that is not ready

By default a schedule runs with what is ready. A server its agent uses that needs sign-in, is
unavailable, is not configured or may not be used does not refuse the schedule:

- Creating, editing and enabling it are not refused.
- A server that cannot be reached may only be starting. The occurrence stays due and its
  servers are checked again about once a minute, for up to `interface.schedules.mcpWaitMinutes`
  (default 5, 0 does not wait). It holds no place meanwhile (`recheckAt` on the schedule keeps it
  from being claimed), and Run now does not wait. `mcpWait` says which servers and until when,
  for the card. The owner can end the wait there: `POST /:id/wait` stores the decision and a new
  `claimToken`, so a check already going steps aside, and the next claim carries it out. A server the last run already went without
  is not waited for again, so an outage delays a schedule once (`wait.ts`).
- At each occurrence the readiness check still runs. The servers that are not ready are
  recorded on the run, each with its status and marked `skipped`, and named in the trigger
  the run is started from (`metadata.skip`, beside `metadata.servers`: every server the check
  covered). The run host hands both lists to the grant execution it attaches to the request
  (`without`, read off the request by `readSkippedMCPServers`), and the run loads no tool on
  those servers (`narrowGrantedTools`), with a grant or with none, so it does not stop to ask
  for a sign-in nobody is there to give, and the rest of the agent runs. A tool key is
  resolved to its server among the servers the check covered, longest name first, as tool
  loading resolves it.
- A run that pauses and is resumed rebuilds its tools on a request that is not a trigger. The
  run host (`restore` in `authorization/runtime.ts`) reads the same two lists back from the
  occurrence's run row before any tool is loaded, so a resumed run goes without the same
  servers. The outcomes are written with the run's reservation, before its trigger is
  enqueued, so they are there whatever happens to the bookkeeping that follows.
- A background task or a subagent that the run starts reports back in a later turn, which
  is a request of its own: neither the occurrence's trigger nor its saved job. That turn
  runs in the conversation the occurrence started (each occurrence starts its own), so the
  run host finds the occurrence's run row by that conversation, for the schedule and owner
  the task captured (`getScheduleConversationMCP`), and the turn goes without the same
  servers. The conversation is the signed host's, or the saved job's when the turn is itself
  resumed. With no such row on record the turn loads what the schedule's grant allows.
- A skipped server is a note, not a denial: it neither fails the run nor suspends the
  schedule. It keeps its `reason` (and an unattended-auth diagnosis as the reason
  `provider_missing`), since the owner's way out depends on it: authorizing the schedule, or
  an administrator's configuration, is not what reconnecting the server does. It is recorded
  without `automaticReplay` and `detail`, the fields that make an outcome a denial. The card
  says which servers the last run went without and what to do about each.
- A check that names no server, or that could not be made at all, still stops the occurrence.

An owner who wants the schedule to run only with every server ready sets `mcpStrict` on it
("If a tool is unavailable: Skip the run" in the form). When its servers only cannot be
reached, the run waits as above and is then skipped (`skipped_mcp`), which is no failure and
never suspends the schedule. When one needs sign-in, setup or access, it behaves as the
paragraphs above describe: the occurrence is refused and the schedule suspended.

The schedule card shows failed servers and links to the selected agent for recovery.
A pure pause remains available even when MCP validation fails. This change does not
re-enable existing schedules automatically or repair credentials on the user's behalf.

## Which tools an enrolled schedule may call

When `interface.schedules.mcpConsent.enabled` is on, the schedule's owner decides, in one of
two ways.

A consent is bound to its server's configuration as the registry holds it once inspected
(type, URL, headers, OAuth settings, and whether the server requires OAuth) together with the
operator's declaration. The offer, a run's readiness check and each call read that same entry,
so a server whose `librechat.yaml` leaves `requiresOAuth` to be detected is bound to what was
detected. A change to any of it ends the consent (`binding_mismatch`).

### The whole agent

The grant a new authorization starts from (`everything: true`). The schedule runs with
everything its agents have, as the owner's own chat with the agent would, for as long as the
grant lasts: every tool, skill and MCP server, including one added to the agent after the
grant was made. Nothing is listed and nothing is left out for not being listed.

- The grant still stores a consent for each server the operator declared that the agents use
  when it is made, including one they select as a whole. A declared server they take up later
  has none stored and is covered all the same: its recipient is read from the operator's
  declaration at the call. A call there goes through the same authorization as any granted call
  (recipient, credentials, lifetime, revocation, the owner's permissions), without the check
  against a list of tools and with no definition pin.
- A server with no consent in the grant (one the operator did not declare, a local `stdio`
  server, one the agents took up later) is called as the owner's own use would call it. Before
  each such call `authority.standing` makes the live checks a consented server gets, with no
  server to match: schedules and consent are still on, the owner may still use schedules, MCP
  servers and the agent, and the stored grant is the whole-agent one the run started under,
  for the schedule as it is now, not revoked and not expired.
- A selection of every tool on a declared server names no tool, so nothing is offered to tick
  for it. The resolver reports it under its marker (`sys__all__sys`), which keeps the server
  matched to its consent when the agents switch to such a selection.
- A tool the owner approves call by call stays one through a renewal for the whole agent,
  whether or not the agents still name it: only an explicit `ask` changes that. A run pauses
  for it whichever agent calls it.
- It ends like any grant: at its deadline, when the owner revokes it, when the owner edits the
  schedule, or when a server it holds a consent for is declared for another recipient.
- Anyone who can edit the agent changes what the schedule runs with. That is what the owner
  chose; an owner who does not want it lists the tools instead.

A grant that limits MCP tools only, as an API key's does, cannot be made for the whole agent.

### Tool by tool

The consent offer lists every MCP tool the agent graph selects on servers whose recipient the
operator declared under `mcpConsent.resources`. The owner ticks servers and tools; the grant
stores only those. At run time a tool is allowed when the grant lists it for the calling agent
and that agent still selects it. Anything else is refused with `tool_policy_denied`. A server
that cannot be listed (not declared, declared for another URL, or selected as a whole) is left
out of what the owner is offered, and the rest is still offered.

- Where the offer starts from the whole agent (a new grant, or a stored one made for it), the
  form's boxes start ticked, every one: the declared servers' tools and the other tools
  alike. Choosing tool by tool then leaves out what the owner unticks and nothing else. A
  stored grant that lists its tools starts from what it lists.
- A tool the agent selects later is not allowed until the owner confirms again. It does not
  invalidate the tools already allowed.
- A tool the owner left out does not keep the schedule from running, and the run never loads
  it. The readiness check looks only at what the grant lists. When the run initializes an
  agent, only the MCP tools the grant lists for that agent are asked for
  (`narrowGrantedTools`), so a left-out tool is not defined for the model and a server
  with nothing allowed is not connected to. Should a call to such a tool be made anyway, the
  run's hook turns it away with a plain message and records nothing, and the check at the MCP
  call still refuses it.
- A tool the agent stops selecting is refused, and the consent view reports `changed`.
- A server the owner leaves with no tools is left out of the grant: its calls are refused with
  `consent_missing`.
- Names, MCP annotations and remembered chat approvals confer nothing.

The operator-declared `mcpConsent.readOnlyPolicy` list is retired. The loader warns when the key
is still present and ignores it.

### Tools that are not MCP tools

An agent's other tools (code execution, web search, file search, each action, any other tool it
carries) are offered too, each as its own item, and the dialog has one control that allows
every server and tool at once. The grant stores them per agent (`tools`). Under a grant:

- One the owner allowed loads and runs. The code environment's tools go by several names and
  are all allowed by code execution.
- One the owner left out is not loaded for the run, like a left-out MCP tool, and does not keep
  the schedule from running.
- A tool that reaches the run without having been offered, or the SDK's own controls aside, is
  still refused with `tool_policy_denied`.
- A grant made before these tools could be chosen lists none, so none of them loads until the
  owner confirms again.
- Nothing checks these tools against the stored grant when they are called, as an MCP call is
  checked. The run holds them to the grant it read when it started: they stop at the grant's
  deadline, and a grant that was already revoked allows none. A revocation made while a run is
  under way stops its MCP calls at once and its other tools from the next run.

A grant needs no MCP tool: a schedule whose agents use no MCP server, or none the operator
declared, can be granted for its other tools alone. Such a grant has no consent, so every grant
carries its own lifetime (`grantedAtMs`, `absoluteExpiresAtMs`, `revokedAtMs`); one made before
that is read from its consents (`grantLifetime`). An API key's grant limits MCP tools only.

### Skills

An agent's skills are one item, `skills`, offered for every agent that has skills turned on
where the deployment has the skills capability. It stands for all of them, whichever the
agent can use now or is given later: a skill is content the agent reads, and what a skill
does is done with tools that are items of their own (code execution for a skill's scripts).

- Allowed, the agent's skills are resolved as in chat, and the run's hook lets through the
  two tools the catalog registers (`skill`, `read_file`).
- Left out, `initializeAgent` resolves none for that agent: no catalog is injected, no skill
  tool is registered, and manual or always-apply skills are not primed, so the model is not
  offered what it would be refused.

### Every tool on a declared server

An agent may select a declared server as a whole instead of naming its tools. That
selection is offered as one item for the server (`sys__all__sys`) beside any tools the agents
do name. Ticked, it stands for every tool on that server for that agent, including ones the
server gains later: its key loads, any tool there is authorized, and a connection is admitted
for whatever the agents select. Each tool used under it is still pinned on first use and
refused once its definition changes. It names no tool, so it cannot be asked about call by
call. A grant that names tools keeps meaning those tools when the agent later selects the
whole server.

The owner chooses per server, not per agent, and one agent may select the whole server while
another names a tool there. The dialog therefore sends each named tool along with the item
whenever the item is ticked, and shows them ticked and locked: otherwise a tool left out
beside a ticked whole server would be allowed for the first agent and refused for the second.

### Tools on a server the operator did not declare

A server with nothing under `mcpConsent.resources` has no recipient to hold a consent for: a
local `stdio` server, one the owner added, or one the operator simply never declared. Its
tools are still the owner's to allow. Each one the agents select is offered among the other
tools, under the key the agent has it by (`lookup_mcp_notes`), and a selection of the whole
server is one such key (`sys__all__sys_mcp_notes`), which stands for every tool there.

- Allowed, the key loads for that agent, together with the key for its server alone, and
  the server is made ready.
- A call is let through after `authority.standing` makes the live checks a consented server
  gets, and finds the tool listed for the calling agent. It is then made as the owner's own
  use would make it: with their ordinary credentials for that server.
- There is no recipient to bind and no definition pin, and such a tool cannot be asked about
  call by call. An operator who wants those declares the server.
- A grant that limits MCP tools only, as an API key's does, has no other tools to list them
  among, so it does not cover them.

### Work a run sends to the background

A scheduled run under a grant may send a tool call to the background and start detached
subagent tasks, as the same agent does in chat.

- The call or the child runs in the process that started it, with that run's hooks and the
  tool lists already narrowed to the grant: each MCP call is still authorized where it is
  made, and the run's hook still sees each tool of a detached child (the SDK gives the child
  a fork of the parent's hook registry).
- What it finishes with is picked up in a completion turn: a new request that acts for the
  schedule by the identity captured when the work began. That turn resolves the schedule's
  grant again and runs under it as any run does, so it has what the owner allows then. A
  grant made, narrowed or revoked while the work ran applies; nothing is inherited from the
  run that started the work. A turn resumed after pausing for the owner carries the
  approvals they gave.
- The host addresses that turn to the agent that started the work. Where the root handed off
  to it, the turn's graph does not contain the root, and the run's hook does not ask for it
  there (`execution.completion`): each tool is still checked against what the grant holds
  for the agent that calls it.
- The background poll (`check_background_task`) is a tool the host adds, like the SDK's own
  controls. No owner selects it, so it is not something a grant lists, and it is not refused.
- A schedule that is gone, being deleted, or now runs another agent has no completion turn.
- A schedule held without a grant still starts nothing in the background.
- A run under an API key's grant sends work to the background too. Its completion turn finds
  the key again by the trigger the work kept (`packages/api/src/agents/authority/README.md`),
  and the key's grant, which limits MCP tools only, is attached to that turn as to the first.

### A tool the owner approves call by call

Beside allowing a tool, the owner can set it to "ask me first". The grant stores those tools
(`askTools`), always a subset of the allowed ones.

- **In a run**, the schedule's `PreToolUse` hook answers `ask` for such a tool. The run pauses
  like any tool approval: the schedule shows "Needs approval" and links to the conversation,
  where the owner approves, edits or rejects that use.
- **At the MCP call**, `RunGrantInvocation.authorize` refuses the tool with
  `approval_required` unless the call's id is one the owner approved in the request that
  resumed the run. A hook that times out contributes nothing, so this check, not the hook,
  is what keeps an unapproved call from running.
- **Approvals do not carry over.** They come from the validated decisions of one resume
  request and name tool calls, not tools. The next use asks again.
- **The readiness check** calls nothing and is not asked.

A paused scheduled run needs a shared generation store (Redis streams) and a durable
checkpointer, and `endpoints.agents.toolApproval.enabled` must not be `false`. Where that
holds, a grant that asks turns the approval machinery on for its runs in `bypass` mode, so no
other tool starts prompting. Where it does not, the consent view reports `approval: false`,
the dialog offers no "ask me first", and confirming with `ask` is rejected: a tool nobody can
approve would only ever be refused.

A scheduled run starts either way. Where a pause could not be held, a run whose agents could
pause (the ask-user tool, a tool under an approval rule, an approval hook) is built without
the pause wiring, as a remote API run is (`resolveScheduledPause`): the ask-user tool is left
out, a call whose policy asks is refused for that call, and every other tool runs. Nothing
runs unapproved, and nothing waits for an answer that could not be delivered.

The same holds for an agent whose code runs on a machine its owner attached. Any other caller
with no resume path is refused such an agent before it starts; the scheduled run names what it
is missing (`pauseGap`) and starts. The machine's own policy still decides each call: one it
permits runs, one it denies is denied, and one it would ask about is denied, since there is
nobody to ask. A machine set to ask about every command therefore runs none of them on that
deployment: the model is told each call was refused and the run goes on to its answer.

### A schedule its owner never authorized

A schedule with no grant keeps using its MCP tools unrestricted, as it did before consent
existed. That exemption ends in two ways, and only while `mcpConsent.enabled` is on:

- **The owner edits the schedule.** Any edit other than pausing or resuming it marks the
  schedule (`mcpConsentRequired`).
- **The operator's deadline passes.** `interface.schedules.mcpConsent.requireAfter` is an ISO
  8601 instant with an offset, for example `2027-01-01T00:00:00Z`. Unset, there is no deadline.

From then on each tool call of that schedule is refused with `consent_missing` until the owner
confirms in the authorization dialog: an MCP call at the readiness check and where it is made,
any other tool at the run's hook. The SDK's own controls are not refused. The run itself still
starts and answers without its tools. The consent view reports `required`,
or `requireAfterMs` while the deadline is still ahead.

Every schedule can be authorized, whatever its agent uses: the whole-agent grant needs
nothing declared. A server the operator has not declared under `mcpConsent.resources` cannot
be ticked tool by tool, so a grant that lists its tools leaves it out.

### A schedule authorized as it is created

Where consent is on, the create form asks what the new schedule may use and the schedule is
created with its grant. `POST /api/schedules/mcp-consent/offer` (`{ agent_id }`) answers what a
schedule of that agent could be allowed before it exists; its digest is bound to the owner and
the agent, not to a schedule id. `POST /api/schedules` takes the choice as `authorization`
(`offerDigest`, `lifetimeHours`, and either `everything: true` or `allow`, `ask`, `tools`),
checks it against a fresh offer
(`service.grant`), and writes the grant in the same insert as the schedule. A choice that no
longer fits is refused and nothing is created.

A schedule created without one, by another client for instance, is marked as needing
authorization from the start, so none of its tools runs until its owner confirms.

### A schedule authorized again as it is edited

An edit other than pausing or resuming ends the grant a schedule had: the grant was made for
the schedule as it was. `PATCH /api/schedules/:id` takes the owner's choice as `authorization`
and makes the grant again in the same write, for the revision that write makes, so the
schedule never waits for a second step. With the agent unchanged the choice is made from the
schedule's own offer and names the stored grant (`expectedRevision`, checked like a
confirmation by `service.renew`, which keeps what the stored grant asks about and has pinned).
When the edit moves the schedule to another agent, the choice is made from that agent's offer,
as for a new schedule (`service.grant`). Readiness is checked against the grant the edit
carries, not the one it replaces. A choice that no longer fits is refused and nothing is
edited. The write names the stored grant the new one was decided against
(`replacesMCPConsent`) and matches only while that is still what is stored, untouched: a
revocation or another confirmation since, or a pin or mark a run added, refuses the edit
with `consent_changed`, since consent writes do not move the schedule's edit generation. An edit that carries none behaves as before, and `authorization` alone is not an edit. The
form therefore sends a save that changes only the choice (tools, questions, the whole agent or
the lifetime), or that finds the grant not in force, to the confirmation endpoint, and sends
nothing when the grant in force is already what it shows.

### Time that starts again when the owner signs in

A grant ends, and its owner used to have to come back and confirm the same thing again. Each
completed sign-in now moves the end on (`createSignInRenewal`, `createScheduleRenewal`, and
`renewGrants` for event subscriptions). `refresh` moves `grantedAtMs` and `absoluteExpiresAtMs`
and nothing else: the revision, tools, pins and asks stay, so it can never allow more.

- Renewed: a grant that would be `active` if the clock were ignored, run out or not, for as long as
  it was first given and never longer than today's maximum.
- Left alone: a grant that is revoked, or changed in any way that asks the owner again; one of an
  automation its owner paused, or that has no run left; and one given for less than 168 hours (or
  the maximum, when that is less), which was made to end.
- A schedule that was turned off only because its grant ran out (`consent_expired`) is turned on
  again for its next time. Any other stop stays a stop.
- The write is conditional on the grant that was judged (`extendRunGrant`), so a withdrawal or an
  edit at the same moment wins.
- A refreshed session is not a sign-in: an open tab refreshes with nobody there. The work starts
  after the sign-in is answered and cannot delay or fail it.

Operators turn it off with `interface.schedules.mcpConsent.renewOnSignIn: false` and
`endpoints.agents.events.renewGrantsOnSignIn: false`.

### A tool that changes after it was allowed

The owner allows a tool by name, so the grant also remembers what the tool was. The first
authorized use of a tool (activation preflight or a run) stores a SHA-256 of its whole live
definition on the grant: name, description, input and output schemas, annotations. Every later
use compares the live definition with that pin.

- A different definition is refused with `binding_mismatch` before `tools/call`, and the tool is
  marked as changed on the grant. It stays refused even if the server restores the old
  definition. The grant's other tools stay allowed.
- The consent view reports `changed` and names the tool. Confirming again with the tool ticked
  accepts what the server offers now: the tool is pinned afresh at its next use.
- Confirming again keeps the pins of tools that were not marked, so a renewal cannot quietly
  accept a definition swapped since the last run.
- A grant made before pins existed is pinned at its next use.

The pin is trust on first use. The consent offer does not connect to the server, so a
definition that changes between confirming and the first use is the one that gets pinned.

## Grants held by an API key

The grant code a schedule runs under is not schedule code: it lives in
`packages/api/src/agents/authority/` and serves any subject. A personal agent API key is the
second subject, and its grant is described in that directory's
[README](../agents/authority/README.md).

## Host token-provider context

`createMCPPreflight` and `createInitializeClient` accept a
`HostUpstreamTokenProviderResolver`. The default application does not install one.
The host receives the persisted/authenticated user and these optional fields:

```ts
resolveUpstreamTokenProvider(user, {
  signal,
  context: { scheduleId, ownerId, tenantId, agentId, invocationMode: 'delegated' },
  target: { mcpServer, scopes },
});
```

Admission allocates a proposed schedule ID before preflight and persists that same ID
only if creation succeeds. Preflight is validation, not a provisioning/consent hook:
hosts must not create durable grants keyed by this proposed ID. Failed admission or a
concurrent idempotency-key winner can discard it. Edits
and dispatch use the existing schedule ID. The chat controller builds one `ExecutionContext`
(`packages/api/src/agents/authority/context.ts`) from the verified schedule trigger and
authenticated owner and passes it to the initializer; the host context above is projected
from it before tool loading. A caller that passes none gets no schedule identity.
`agentId` identifies the root scheduled agent throughout child execution and handoffs.
After an approval pause, the resume host rebuilds the context from the saved job after
validating ownership, tenancy, agent identity, and schedule liveness, and passes it the
same way; resume body fields cannot replace it.
The existing resolver closure is passed through tool discovery, execution, and reconnects;
it never goes into tool arguments or durable job payloads.

Each OBO consumer supplies its server name and configured scopes after its existing trust
check. A run shares in-flight lookups and successful providers only for identical server
and scope pairs. Failed or empty lookups may retry; cancellation belongs to the owning run,
so cancelling one child does not cancel a sibling's lookup.

`tenantId` is absent in deployments without tenancy. `context` is absent for legacy callers
that supply no schedule ID or verified trigger, and `target` is absent for legacy consumers.
Existing callbacks may ignore the new fields. Hosts needing either field must reject its
absence. Context describes execution; it is not a consent grant or permission to mint.
Current schedules execute with their owner's authority, hence `delegated`. Dedicated agent
authorization requires a separate implementation. Scopes are not an STS audience; audience
mapping and authorization remain the host's responsibility.

This interface adds no token store, STS exchange, consent API, or new MCP credential mode.

## Host-Supplied Resource Bearers

Scheduled direct-bearer MCP configurations require an explicit trusted host.
`createScheduledMCPBearerHost` accepts the A1 resource-bearer resolver, current
invocation authority, and live enrollment resolver. Supply the same host to
`createMCPPreflight({ scheduledBearerHost })` and
`createInitializeClient({ scheduledBearerHost })`. The default application
installs neither adapter, so unattended direct-bearer use fails closed.

The accepted resource must use `credentialMode: resource_bearer`, an exact URL,
issuer, audience, scopes and configuration revision. Existing browser-bearer
routing is supported only through its Authorization header; resource tokens
cannot enter URLs, subprocess arguments, OBO assertions or OAuth exchanges.
No login refresh token or second credential store is added.

When an enabled schedule is created, both availability settings probe the servers
in the owner's new grant at `activation`. With "Skip the run", an edit that supplies
a new grant also probes that grant. The host checks that the saved schedule and grant
revisions still match the edit before and after the bearer lookup. A failed server
probe blocks a strict save. A preflight timeout can block either setting.

The new grant belongs only to that request until the schedule and grant are saved
together. Permissive edits, edits without a new grant (including re-enabling),
and runs use stored consent for bearer authorization.

The request captures owner, tenant and enrolled root identity, including restored
approval requests. Every mint/use rechecks current authority and the owner's allowed tools.
Tokens are cached only within that request and binding, never allow decisions.
Resource rejection ends the attempt without minting/replaying `tools/call`.
Interactive sessions, stored OAuth, OBO and static sibling servers retain their
credential paths. Legacy jobs missing trusted identity cannot acquire a bearer.

A3 execution enforcement, provider acceptance and compatible all-replica upgrade
remain activation prerequisites. Keep enrollment disabled during upgrade/drain;
old workers cannot inherit the new guards. Local SDK fixtures certify this wiring,
not a deployed provider. No managed infrastructure is required by the interface.

## Receipt outages and owner-loss recovery

`interface.schedules.mcpReceiptRetry` configures `baseMs` (default 250) and
`maxMs` (default 30000). Equal-jitter exponential waits coalesce identical
occurrence diagnoses. Shutdown interrupts waits without admitting model continuation;
retained evidence still blocks success and cleanup. Configuration is read only after a
failed admission, from the trusted owner/tenant configuration.

A retained Redis generation whose provider process was killed cannot acknowledge its
own drain. Hosts may supply `confirmScheduleProviderOwnerLoss` to `createSchedulesService`.
It receives stream, epoch, provider segment, schedule/occurrence, owner/tenant and observed
liveness. Return that exact identity only after confirming the process has terminated and
cannot issue trailing writes. Alive, unreachable or uncertain owners return `null`.
The store CAS rejects replacements, changed segments, renewed liveness or mismatched scope.
Recovery preserves denial receipts and parks accepted steers before settlement.

The default host supplies no process-termination oracle. Such unknown-owner obligations
remain retained until an operator can confirm termination; elapsed time or a missing
heartbeat must never substitute for that proof. This is an activation/operations gate,
not a new managed infrastructure requirement or an authorization bypass.

# Schedules that end

A one-time schedule is stored as a yearly cron expression plus the exact moment (`cadence.at`).
A replica from before one-time schedules reads the expression as an ordinary cron cadence, so it
can still fire the schedule during a rolling upgrade. It would then arm next year's run, which
`getEndedSchedules` finds, so a current replica finishes the schedule. `cadence.ts`
(`storeCadence`, `readCadence`) is the only place that translates between the stored and the wire
form.

The moment may be at most 364 days ahead (`ONCE_MAX_DAYS`), because such a replica fires at the
first match of the expression. One for 29 February has its first match on that day, so it is
created within the year before like any other.

After a downgrade for good, no replica is left that finishes them: an older version runs each
one-time schedule again every year. Turn off or delete the unfinished ones first.

A one-time schedule runs on a whole minute and without jitter. The interval floor does not apply
to it. One that is late, because the server was down or had no free place, runs for up to
`interface.schedules.once.lateMinutes`, not `startWithinMinutes`, and keeps its turn until then.
After that it is finished with `disabledReason: 'missed'`, and its history shows the missed run.
A run that starts five minutes late or more is told its planned time and how late it is, at the
end of its prompt, and Automations shows it as late.

A repeating schedule with `endsAt` runs its last occurrence at or before that moment. The jitter
is added afterwards, so that run may start up to two minutes later. The schedule is finished as
soon as its last run settles, which can be before `endsAt`. A replica that does not know `endsAt`
may arm a run past it; a current replica that claims the run finishes the schedule instead, and
`getEndedSchedules` finds it once the end is behind. The list answers `limits.ends`, because an
older server drops the field without a word.

A finished schedule is turned off, has `finishedAt`, and gives its slot back. It is removed with
its run history after `interface.schedules.once.keepDays`; the chats stay. Turning it on again
with a new time or a later end claims a slot again.

# Schedules an agent makes

`tools.ts` holds `create_schedule`, `list_schedules` and `cancel_schedule`, which the `schedule`
marker in an agent's `tools` stands for. They write through `createScheduleWriter`, as the routes
do, so ownership, permissions, limits and readiness are checked once and in one place.

- The tools act for the signed-in person and schedule only the agent that runs them.
- They are deferred unless the agent's `tool_options.schedule.defer_loading` is `false`.
- `agents/automations/settings.ts` combines the operator's limits (`endpoints.agents.schedule`)
  with the agent's (`tool_options.schedule.limits`). The stricter value counts.
- The limit per chat holds for calls made at the same time: each unfinished schedule of a chat
  takes a numbered place under a unique index, as each schedule of a person takes a slot.
- `agents/automations/approval.ts` decides at run start whether `create_schedule` asks. It asks
  unless `toolApproval.allow` names it, or the person chose "Always allow" for the chat. Where
  nobody can see the question, the tool is taken from the run and `list_schedules` says why. An
  "Always allow" counts only in a run whose questions the person could answer.
- A background response of an API key asks the key's owner, signed in, on the page of the
  response (`isRunOfOwner` in `agents/responses/person.ts`). It asks each time: neither an
  "Always allow" in the chat nor the agent's own `approval_mode` skips the question. A key of an
  integration, one limited to its own chats, and one limited to its grants get no such tool. Other
  API runs answer in the same request, so they cannot wait for a yes and get none either.
- The question shows the agent, the whole prompt, when or how often it runs, and where the answer
  goes. In LibreChat's own chat it also asks which tools the runs may use where `mcpConsent` is on,
  and says that they may use all of them where it is off. An operator who turns `mcpConsent` off
  later lifts every such choice: each schedule then runs with all its agent has. The question
  offers no edited call, so a changed request is a new call that asks again.
- A run that a schedule or an event started can only list, unless
  `endpoints.agents.schedule.unattended` is on.
- `cancel_schedule` removes only what an agent made (`origin` is set).
