# Agent tool approval modes

MCP tool rows expose a shield menu beside defer, programmatic, background and intent options.
The header menu changes all currently listed tools. Newly discovered tools inherit policy.
Selections belong to the agent, not the shared MCP server.

| Mode                          | Behavior                                                                     |
| ----------------------------- | ---------------------------------------------------------------------------- |
| Inherited                     | No agent-specific rule.                                                      |
| Always ask                    | Review each call.                                                            |
| Always approve                | No agent-specific prompt. Administrator requirements still win.              |
| Ask once per chat             | Remember a successful, manually approved call for this user, agent and chat. |
| Ask once, then always approve | Remember it for this user and agent across chats.                            |

Remembered approval covers different arguments. The approval view discloses that scope.
A grant-store outage at pause, resume, invocation or transport keeps a reviewed non-OAuth foreground call one-time, even after storage recovers. OAuth and unknown-auth calls still require verified account generations.
Reject, edit, respond, failed execution, detached launches and expired approvals do not create grants. Success can teach approval only after the execution target has been verified. A launch handle never teaches approval; pending-call ownership is retired at settlement.
A changed connection, active MCP OAuth credential generation, raw upstream tool, schema or mode revision requires fresh approval. Retained OAuth records are ignored when the executing connection uses API-key, direct-bearer or OBO authentication; active MCP OAuth account-change fences remain enforced. Authentication that depends on a runtime-resolved URL remains conservative until detection: manual review pins the stored OAuth generation instead of assuming non-OAuth. OAuth generation changes, including conservative refresh fences, may require another review; token bytes themselves are never consent identity. Review-only authority pins resolved routing and principal identity even when consent cannot be remembered. A manually reviewed non-rememberable connection executes only in the foreground; approving a background request does not authorize detached execution. Execution rechecks the loaded target and current grant before invocation. The approved OAuth generation is pinned to every transport send and recovery retry. Request-scoped, templated or
unresolved connections cannot retain approval. Reset in the tool menu revokes your grants
across chats. In-flight approvals cannot restore a revoked grant. Refresh and reconnect do not reset a chat.

## Activation

Upgrade every serving replica before enabling authoring:

```yaml
endpoints:
  agents:
    toolApproval:
      enabled: true
      mode: bypass
      agentModes: true
      grantLookupTimeoutMs: 3000
```

Explicit administrator deny/ask rules and hooks remain authoritative. Approval grants do not
supply missing permissions or credentials. Hosts without a supported approval responder block
calls requiring review. An inner/programmatic path that cannot evaluate the agent policy refuses
execution rather than treating an automatic mode as a bypass. Input/output scripts are not part of this feature.

Rules and hooks also check arguments that a person edited before approving a call. A denial refuses
the call, and a question counts as answered, because the person wrote these arguments. A check that
fails refuses the call; approving it as it was shown is still possible. A plugin guard whose failures
are set to `allow` (`agentPlugins.onGuardFailure`) does not refuse it.

## Tools called from code and from MCP Apps

The rules and hooks of a run also decide about tools that its code calls through
`run_tools_with_bash` or `run_tools_with_code`, in subagents too. Code cannot wait for a person,
so a tool they would ask about is refused there, and the program receives the reason. List tools
that code may use without a question under `allow`.

A tool that an MCP App calls follows the endpoint's rules and hooks. The person confirms each of
these calls in the App's view, so a rule that asks is already met. A denied tool is not called,
and neither is one whose check fails or whose arguments a hook would change.

## Tools that the provider runs

Some providers search the web themselves while they answer. The server never sees such a search as a
call, so only a rule that denies can hold for it: with `web_search` under `deny` the search is left
out of the request, however it was switched on (a parameter, a preset, `addParams`, OpenRouter's
plugin), and out of requests for titles, labels and summaries too. `url_context` does the same for Google's
reader of addresses. The mode `dontAsk` leaves out both unless `allow` lists them. A rule that asks,
a hook and a plugin's guard do not reach a search of the provider. To have people asked, switch the
provider's search off and use LibreChat's own `web_search`.

A rule does not change the model. Models that always search, such as OpenRouter's `:online`
variants, search anyway, and so do fields in the provider's own format, such as
`web_search_options`, that `addParams` sends. Leave them out of the configuration.

## Tools of actions

A function of an action can have two names, because older agents keep the name it was saved with.
`deny` and `ask` hold for both names, whichever of them the rule uses, and so does the matcher of a
hook. A hook is called once and is told the present name. `allow`, and an answer that is remembered,
hold only for the name they were given for.

## Compatibility and rollback

Existing agents inherit policy. Disabling `agentModes` disables authoring and remembered grants;
stored manual-review requirements remain enforced while endpoint approvals are enabled.
Older clients can drop these fields when editing agents. Do not enable authoring during a rolling
upgrade. Before downgrading the server, enforce affected tools through administrator ask/deny
rules and stop active runs. Do not downgrade into a bypass baseline that ignores agent requirements.

## Personal reset

Shared-agent viewers can reset their consent from agent details or the read-only agent panel. Reset does not require EDIT permission or reveal tool configuration. It changes no agent options. Agent-wide reset fences all tools, including unseen in-flight approvals. Stale completions cannot overwrite consent renewed after reset; the per-tool shield menu still supports targeted reset.

Reset accepts the same tenant-scoped `manage:agents` capability or VIEW ACL as normal agent access. It always resets the authenticated user’s consent.

Renewable OpenID/Graph credential placeholders are excluded from review authority in env, arguments, URLs, OAuth fields and headers. Surrounding routing and principal values remain bound. Persistence rechecks OAuth generation and atomically compares the captured consent binding, so stale completions cannot replace consent for a new account, connection, schema or approval revision.

Approval ownership is invocation-specific. A delayed background completion cannot retire a newer call with the same provider ID. Registry timestamps and inspection summaries do not change authority. Renewable placeholders introduced by environment or custom-variable substitution are masked before credential resolution, without changing normal transport resolution.

Scheduled-run pause admission checks each agent’s reachable tools and verified aliases. Options retained for deselected tools do not make an initialized run pause-capable. Unresolved lazy tool surfaces remain fail-closed.
