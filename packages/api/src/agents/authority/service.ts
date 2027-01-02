import { createHash, randomUUID } from 'node:crypto';
import {
  Constants,
  DEFAULT_RUN_GRANT_LIFETIME_HOURS,
  Tools,
  canonicalizeCodeWorkspaceSelections,
  grantLifetime,
  MAX_RUN_GRANT_ITEMS,
  MAX_RUN_GRANT_AGENTS,
  codeWorkspaceDefaultsSchema,
  runGrantTargetSchema,
  isUnclearGrantItem,
  createGrantItemReader,
  isGrantGroup,
} from 'librechat-data-provider';
import type {
  CodeWorkspaceSelection,
  RunGrantConsent,
  RunGrantIdentity,
  RunGrant,
  ScheduledMCPIdentity,
  RunGrantResource,
  RunGrantTarget,
  RunGrantView,
  ScheduleAuthorization,
  RunGrantToolSelection,
  RenewRunGrant,
  ConfirmRunGrant,
} from 'librechat-data-provider';
import type { RunGrantExtension, RunGrantSnapshot, RunGrantStorage } from '@librechat/data-schemas';
import type { RunGrantAuthority, RunGrantFailureReason, RunGrantGroups } from './contract';
import { getRunGrantPolicyRevision } from './policy';
import { failureFixtures } from './failures';

const HOUR_MS = 3_600_000;

/** For what an item is, not for which server it is on. */
const readItem = createGrantItemReader();

export interface RunGrantLimits {
  enabled: boolean;
  maxLifetimeHours: number;
  /** From then on a schedule with no grant can no longer use MCP tools. */
  requireAfterMs?: number;
  /** A call governed by an operator declaration must use a resource-bound grant. */
  declaredServers?: readonly string[];
}

/**
 * A schedule its owner never authorized keeps using MCP tools unrestricted, until the owner
 * edits it or the operator's deadline passes. Nothing is required where consent is off.
 */
function requiresGrant(
  limits: RunGrantLimits,
  snapshot: { required?: boolean },
  nowMs: number,
): boolean {
  return (
    limits.enabled &&
    (snapshot.required === true ||
      (limits.requireAfterMs != null && nowMs >= limits.requireAfterMs))
  );
}
export type RunGrantTargetResolver<Identity extends RunGrantIdentity = ScheduledMCPIdentity> = (
  identity: Identity,
  options: { signal?: AbortSignal },
) => Promise<readonly RunGrantTarget[]>;

/** The agents' tools that are not MCP tools, each of which the owner may allow or leave out. */
export type RunGrantToolsResolver<Identity extends RunGrantIdentity = ScheduledMCPIdentity> = (
  identity: Identity,
  options: { signal?: AbortSignal },
) => Promise<readonly RunGrantToolSelection[]>;

/** What the agents' selections of a whole server or of all skills stand for now, where a grant names each. */
export type RunGrantGroupsResolver<Identity extends RunGrantIdentity = ScheduledMCPIdentity> = (
  identity: Identity,
  options: { signal?: AbortSignal },
) => Promise<RunGrantGroups | undefined>;

/** The name of every MCP server the agents select a tool on, whether or not it can be offered. */
export type RunGrantServersResolver<Identity extends RunGrantIdentity = ScheduledMCPIdentity> = (
  identity: Identity,
  options: { signal?: AbortSignal },
) => Promise<readonly string[]>;

/** The grant's subject is a schedule unless said otherwise: an API key and agent is the other. */
export interface RunGrantServiceDeps<Identity extends RunGrantIdentity = ScheduledMCPIdentity> {
  storage: RunGrantStorage<Identity>;
  getLimits: (identity: Identity) => Promise<RunGrantLimits>;
  /** Loads current user/tenant/role and schedule/agent/resource access; no role snapshot. */
  canUse: (identity: Identity, options: { signal?: AbortSignal }) => Promise<boolean>;
  /**
   * Whether the owner may use MCP servers now, asked before an MCP call is let through.
   * Absent, `canUse` answers for it. Authorizing the other tools does not depend on it.
   */
  canUseMCP?: (identity: Identity, options: { signal?: AbortSignal }) => Promise<boolean>;
  /** What the owner can be offered now: reachable agents' selected tools, per declared server. */
  resolveEnrollment?: RunGrantTargetResolver<Identity>;
  /** The agents' other tools on offer. Absent, a grant covers MCP tools only. */
  resolveTools?: RunGrantToolsResolver<Identity>;
  /** The servers in use, for telling a server that lost its declaration from one that is gone. */
  resolveServers?: RunGrantServersResolver<Identity>;
  /** Absent, a selection of a whole server or of all skills is offered as one item. */
  resolveGroups?: RunGrantGroupsResolver<Identity>;
  /** Whether a run of this subject can pause for the owner's approval here. Absent, it cannot. */
  canPause?: (identity: Identity) => Promise<boolean>;
  /** Moves a grant's end on when its owner signs in (`refresh`). Absent, it runs out. */
  signIn?: {
    renews: (identity: Identity) => Promise<boolean>;
    extend: RunGrantExtension<Identity>['extendRunGrant'];
  };
  /** Whether saving a stored subject renews its grant (`extend`), so a view says what it would. */
  extends?: boolean;
  /** A grant of this subject names its tools: none is offered, made or renewed for the whole agent. */
  listed?: boolean;
  now?: () => number;
}

export class RunGrantError extends Error {
  constructor(
    readonly code:
      | 'consent_unavailable'
      | 'consent_forbidden'
      | 'consent_not_found'
      | 'consent_changed'
      | 'consent_invalid'
      /** More tools for one agent, or more agents, than a grant can list. */
      | 'consent_limit',
  ) {
    super(code);
    this.name = 'RunGrantError';
  }
}

function canonicalTargets(
  targets: readonly RunGrantTarget[],
  /** A grant for other tools only names no MCP server. */
  options: { empty?: boolean } = {},
): RunGrantTarget[] {
  if ((!targets.length && options.empty !== true) || targets.length > 32)
    throw new RunGrantError('consent_unavailable');
  const servers = new Set<string>();
  return targets
    .map((target) => {
      const parsed = runGrantTargetSchema.parse(target);
      if (
        servers.has(parsed.resource.serverName) ||
        parsed.resource.credentialMode === 'browser_bearer'
      )
        throw new RunGrantError('consent_invalid');
      servers.add(parsed.resource.serverName);
      const agents = new Set<string>();
      const permittedTools = parsed.permittedTools
        .map((selection) => {
          if (agents.has(selection.agentId)) throw new RunGrantError('consent_invalid');
          agents.add(selection.agentId);
          return { agentId: selection.agentId, tools: [...new Set(selection.tools)].sort() };
        })
        .sort((a, b) => a.agentId.localeCompare(b.agentId));
      return {
        ...parsed,
        permittedTools,
        resource: { ...parsed.resource, scopes: [...new Set(parsed.resource.scopes)].sort() },
      };
    })
    .sort((a, b) => a.resource.serverName.localeCompare(b.resource.serverName));
}

function sameResource(left: RunGrantResource, right: RunGrantResource): boolean {
  const binding = (resource: RunGrantResource) => [
    resource.serverName,
    resource.url,
    resource.configurationRevision,
    resource.credentialMode,
    resource.issuer,
    resource.audience,
    [...new Set(resource.scopes)].sort(),
  ];
  return JSON.stringify(binding(left)) === JSON.stringify(binding(right));
}

/** The tools a grant allows on each server, across every agent that selected them. */
function allowedTools(targets: readonly RunGrantTarget[]): Record<string, string[]> {
  return Object.fromEntries(
    targets.map((target) => [
      target.resource.serverName,
      [...new Set(target.permittedTools.flatMap((selection) => selection.tools))].sort(),
    ]),
  );
}

/**
 * Narrows the offer to what the owner chose. Every chosen server and tool must be on offer,
 * and a server with nothing chosen is left out of the grant altogether.
 */
function selectAllowed(
  offered: readonly RunGrantTarget[],
  allow: ConfirmRunGrant['allow'],
): RunGrantTarget[] {
  const chosen: RunGrantTarget[] = [];
  for (const [serverName, tools] of Object.entries(allow)) {
    const target = offered.find((item) => item.resource.serverName === serverName);
    const selected = new Set(tools);
    // Built once per server: a selection can run to thousands of tools across many agents.
    const onOffer = new Set(target?.permittedTools.flatMap((selection) => selection.tools));
    if (!target || tools.some((tool) => !onOffer.has(tool)))
      throw new RunGrantError('consent_invalid');
    const permittedTools = target.permittedTools
      .map(({ agentId, tools: offeredTools }) => ({
        agentId,
        tools: offeredTools.filter((tool) => selected.has(tool)),
      }))
      .filter((selection) => selection.tools.length > 0);
    if (permittedTools.length === 0) continue;
    chosen.push({
      resource: target.resource,
      permittedTools,
      policyRevision: getRunGrantPolicyRevision(permittedTools),
    });
  }
  // No MCP tool chosen: the grant may still allow the agents' other tools.
  return canonicalTargets(chosen, { empty: true });
}

/**
 * Of the allowed tools, the ones the owner approves call by call. Each must be allowed on a
 * server that made it into the grant. A confirmation that says nothing about asking keeps
 * what the stored grant asks about, for the tools still allowed: only an explicit choice
 * turns a tool the owner approves each time into one that runs unattended.
 *
 * A grant of the whole agent (`whole`) allows every tool on its servers, named there or not,
 * so a question about any tool on one of them holds: the agents may have come to select the
 * server as a whole, which names none.
 */
function selectAsking(
  chosen: readonly RunGrantTarget[],
  ask: ConfirmRunGrant['ask'],
  stored: Record<string, string[]>,
  whole = false,
): Record<string, string[]> {
  const allowed = allowedTools(chosen);
  // The whole server is not something to ask about: it names no tool to pause for. A tool it
  // covers is: allowed there by name, or through a grant of the whole server to some agent.
  const askable = (serverName: string, tool: string): boolean => {
    const tools = allowed[serverName];
    if (tool === Constants.mcp_all || tools == null) return false;
    return whole || tools.includes(tool) || tools.includes(Constants.mcp_all);
  };
  if (ask == null)
    return Object.fromEntries(
      Object.entries(stored)
        .map(([serverName, tools]): [string, string[]] => [
          serverName,
          tools.filter((tool) => askable(serverName, tool)),
        ])
        .filter(([, tools]) => tools.length > 0),
    );
  return Object.fromEntries(
    Object.entries(ask)
      .filter(([, tools]) => tools.length > 0)
      .map(([serverName, tools]) => {
        if (tools.some((tool) => !askable(serverName, tool)))
          throw new RunGrantError('consent_invalid');
        return [serverName, [...new Set(tools)].sort()];
      }),
  );
}

/** Whether the grant still fits what is on offer: same recipients, and every allowed tool still selected. */
function coversGrant(
  offered: readonly RunGrantTarget[],
  granted: readonly RunGrantTarget[],
): boolean {
  return granted.every((grant) => {
    const target = offered.find((item) => item.resource.serverName === grant.resource.serverName);
    return (
      target != null &&
      sameResource(target.resource, grant.resource) &&
      grant.permittedTools.every(({ agentId, tools }) => {
        const current = target.permittedTools.find((selection) => selection.agentId === agentId);
        // A grant of the whole server fits whatever the agent selects there now.
        return (
          current != null &&
          tools.every((tool) => tool === Constants.mcp_all || covers(current, tool))
        );
      })
    );
  });
}

/**
 * Whether a per-agent selection covers a tool: it names the tool, or it is of the whole
 * server (`mcp_all`), which stands for every tool there, named or not, now or later.
 */
function covers(selection: RunGrantToolSelection | undefined, tool: string): boolean {
  return (
    selection != null &&
    (selection.tools.includes(tool) || selection.tools.includes(Constants.mcp_all))
  );
}

/**
 * For a grant of the whole agent: its servers still on offer are the ones it was made for.
 * What the agents select there may have changed since, and a server may be gone. One that
 * is still `used` but no longer on offer has lost its declaration, or is declared for another
 * URL: its calls are refused, so the grant no longer fits.
 */
function keepsResources(
  offered: readonly RunGrantTarget[],
  granted: readonly RunGrantTarget[],
  used: readonly string[] = [],
): boolean {
  return granted.every((grant) => {
    const { serverName } = grant.resource;
    const target = offered.find((item) => item.resource.serverName === serverName);
    return target ? sameResource(target.resource, grant.resource) : !used.includes(serverName);
  });
}

/**
 * What a view says of the groups: names for their items, the ones that could not be read, and
 * the servers of `items` that no agent uses, so that each item is shown on the server a run
 * takes it for.
 */
function shownGroups(
  groups: RunGrantGroups | undefined,
  items: readonly string[],
  used: readonly string[],
): Pick<RunGrantView['tools'], 'labels' | 'effects' | 'unread' | 'unclear' | 'unusedServers'> {
  const unread = groups ? toolNames(groups.unread) : [];
  const unused = groups?.serversOf(items).filter((name) => !used.includes(name)) ?? [];
  return {
    ...(unused.length > 0 && { unusedServers: unused }),
    ...(groups && Object.keys(groups.labels).length > 0 && { labels: groups.labels }),
    ...(groups?.effects && Object.keys(groups.effects).length > 0 && { effects: groups.effects }),
    ...(unread.length > 0 && { unread }),
    ...(groups && groups.unclear.length > 0 && { unclear: groups.unclear }),
  };
}

/** Whether the agents select something that is not on offer, which the owner is told about. */
const leftOut = (groups: RunGrantGroups | undefined): boolean =>
  groups != null && groups.unread.length + groups.unclear.length > 0;

/** The groups with a name for each skill among `items` that is not on offer now. */
async function nameKept(
  groups: RunGrantGroups | undefined,
  items: readonly string[],
): Promise<RunGrantGroups | undefined> {
  const unnamed = [...new Set(items)].filter(
    (item) => groups?.labels[item] == null && readItem(item).kind === 'skill',
  );
  if (!groups?.name || unnamed.length === 0) return groups;
  return { ...groups, labels: { ...groups.labels, ...(await groups.name(unnamed)) } };
}

/** Every tool named in a set of per-agent selections, once. */
function toolNames(selections: readonly RunGrantToolSelection[]): string[] {
  return [...new Set(selections.flatMap((selection) => selection.tools))].sort();
}

/**
 * Of the agents' tools that are not MCP tools, the ones the owner allows, per agent that has
 * them. Each must be on offer.
 */
function selectTools(
  offered: readonly RunGrantToolSelection[],
  chosen: readonly string[],
): RunGrantToolSelection[] {
  const onOffer = new Set(toolNames(offered));
  const names = new Set(chosen);
  if ([...names].some((tool) => !onOffer.has(tool))) throw new RunGrantError('consent_invalid');
  return offered
    .map(({ agentId, tools }) => ({ agentId, tools: tools.filter((tool) => names.has(tool)) }))
    .filter((selection) => selection.tools.length > 0);
}

/**
 * Of the tools on offer, the ones the stored grant already allows the same agent. An agent
 * that took up a tool since is not given it because another agent was allowed one of that name.
 * A server or the skills held as a whole stand for what is there now, unless the owner took the
 * access back: then nothing they did not name is theirs to keep.
 */
function heldTools(
  offered: readonly RunGrantToolSelection[],
  enrollment: RunGrant<RunGrantIdentity> | null | undefined,
  groups?: RunGrantGroups,
): RunGrantToolSelection[] {
  const includes = enrollment && !grantLifetime(enrollment).revoked ? groups?.includes : undefined;
  return offered
    .map(({ agentId, tools }) => {
      const held = enrollment?.tools?.find((selection) => selection.agentId === agentId);
      return {
        agentId,
        tools: tools.filter(
          (tool) =>
            covers(held, tool) || held?.tools.some((item) => includes?.(item, tool)) === true,
        ),
      };
    })
    .filter((selection) => selection.tools.length > 0);
}

/**
 * The tools on offer that every agent with them is allowed already. One the owner allowed an
 * agent, and another has since taken up, is not among them: choosing it by name would allow
 * it for both.
 */
function keptTools(
  offered: readonly RunGrantToolSelection[],
  held: readonly RunGrantToolSelection[],
): string[] {
  const allowed = new Map(held.map(({ agentId, tools }) => [agentId, new Set(tools)]));
  const missing = new Set(
    offered.flatMap(({ agentId, tools }) =>
      tools.filter((tool) => allowed.get(agentId)?.has(tool) !== true),
    ),
  );
  return toolNames(offered).filter((tool) => !missing.has(tool));
}

/**
 * The offer with what the stored grant already allows of each group that could not be read:
 * that much stays the owner's to keep, and nothing is added. A grant that holds the group as
 * a whole keeps it so only to the end it has already ({@link wholeUntil}).
 */
function keepUnread(
  offered: readonly RunGrantToolSelection[],
  enrollment: RunGrant<RunGrantIdentity> | null | undefined,
  groups: RunGrantGroups | undefined,
  now: number,
): readonly RunGrantToolSelection[] {
  if (!enrollment || !groups?.unread.length) return offered;
  const { revoked, expiresAtMs } = grantLifetime(enrollment);
  const lasts = !revoked && expiresAtMs > now;
  const kept = new Map(offered.map(({ agentId, tools }) => [agentId, new Set(tools)]));
  for (const { agentId, tools: unread } of groups.unread) {
    const stored = enrollment.tools?.find((selection) => selection.agentId === agentId)?.tools;
    const tools = kept.get(agentId) ?? new Set<string>();
    for (const group of unread) {
      if (lasts && (enrollment.everything === true || stored?.includes(group))) tools.add(group);
      for (const item of stored ?? []) if (groups.includes(group, item)) tools.add(item);
    }
    if (tools.size > 0) kept.set(agentId, tools);
  }
  return [...kept]
    .map(([agentId, tools]) => ({ agentId, tools: [...tools].sort() }))
    .sort((a, b) => a.agentId.localeCompare(b.agentId));
}

/** Whether some agent is allowed a whole server or all skills, not each tool by itself. */
const holdsGroup = (selections: readonly RunGrantToolSelection[] | undefined): boolean =>
  selections?.some(({ tools }) => tools.some((tool) => isGrantGroup(readItem(tool)))) === true;

/**
 * When a new grant has to end that still holds a whole group, where grants name each tool: with
 * the grant it replaces. What the group gains later is never allowed for longer than it was.
 */
function wholeUntil(
  others: readonly RunGrantToolSelection[],
  enrollment: RunGrant<RunGrantIdentity> | null | undefined,
  groups: RunGrantGroups | undefined,
): number | undefined {
  if (!groups || !enrollment || !holdsGroup(others)) return undefined;
  return grantLifetime(enrollment).expiresAtMs;
}

/** What a renewal carries on, and for how long. */
interface Held {
  others: readonly RunGrantToolSelection[];
  lifetimeHours: number;
  untilMs?: number;
}

/**
 * What a stored grant renews to without its owner choosing again, or `null` when they have to:
 * there is none, it was revoked, or nothing it allows is on offer. So is one that holds a
 * consent for a declared server: its tools may have changed, and which of them ask first is
 * the owner's to see and choose. It only ever narrows, and it lasts as long as the owner
 * chose, within the maximum there is now. One made for the whole agent narrows to the tools
 * the agents have now, by name: what they take up later is not in it.
 */
function heldGrant<Identity extends RunGrantIdentity>(input: {
  snapshot: RunGrantSnapshot<Identity>;
  scope: string | undefined;
  others: readonly RunGrantToolSelection[];
  groups?: RunGrantGroups;
  maxLifetimeHours: number;
}): Held | null {
  const { enrollment, review } = input.snapshot;
  if (!enrollment || review === true || enrollment.consents.length > 0) return null;
  const { revoked, expiresAtMs } = grantLifetime(enrollment);
  const workspaces = enrollment.version === 2 ? enrollment.workspaceDigest : undefined;
  if (revoked || workspaces !== input.scope) return null;
  const others =
    enrollment.everything === true
      ? input.others
      : heldTools(input.others, enrollment, input.groups);
  if (others.length === 0) return null;
  const hours = Math.floor((expiresAtMs - (enrollment.grantedAtMs ?? expiresAtMs)) / 3_600_000);
  return {
    others,
    lifetimeHours: Math.max(1, Math.min(input.maxLifetimeHours, hours)),
    untilMs: wholeUntil(others, enrollment, input.groups),
  };
}

/**
 * How short a grant can be and still be renewed at sign-in. The dialogs start at the longest
 * there is, so a shorter one was typed by an owner who meant it to end.
 */
const renewalFloorHours = (maxLifetimeHours: number): number =>
  Math.min(maxLifetimeHours, DEFAULT_RUN_GRANT_LIFETIME_HOURS);

/** How long a grant was made for. */
export function grantLength(grant: RunGrant<RunGrantIdentity>): number {
  const grantedAtMs =
    grant.absoluteExpiresAtMs != null
      ? (grant.grantedAtMs ?? grant.absoluteExpiresAtMs)
      : Math.max(...grant.consents.map((consent) => consent.grantedAtMs));
  return grantLifetime(grant).expiresAtMs - grantedAtMs;
}

/** Allowed tools the grant asks the owner about before each use, by server. */
function askingTools(
  consents: readonly RunGrantConsent<RunGrantIdentity>[],
): Record<string, string[]> {
  return Object.fromEntries(
    consents
      .filter((consent) => consent.askTools?.length)
      .map((consent) => [consent.resource.serverName, [...consent.askTools!].sort()]),
  );
}

/** Allowed tools a run saw with a definition other than their pin, by server. */
function changedTools(
  consents: readonly RunGrantConsent<RunGrantIdentity>[],
): Record<string, string[]> {
  return Object.fromEntries(
    consents
      .filter((consent) => consent.changedTools?.length)
      .map((consent) => [consent.resource.serverName, [...consent.changedTools!].sort()]),
  );
}

/**
 * Pins survive a renewal so confirming again cannot quietly accept a definition nobody has
 * looked at. A tool marked as changed loses its pin: confirming it is the owner's decision
 * to accept what the server offers now, and its next use is pinned afresh.
 */
function carriedPins(
  target: RunGrantTarget,
  prior?: RunGrantConsent<RunGrantIdentity>,
): Pick<RunGrantConsent<RunGrantIdentity>, 'definitions'> {
  if (!prior?.definitions || !sameResource(prior.resource, target.resource)) return {};
  const allowed = new Set(target.permittedTools.flatMap((selection) => selection.tools));
  const marked = new Set(prior.changedTools);
  // A grant of the whole server keeps the pin of every tool used under it: the tool is not
  // named, but it is still allowed, and its pin is what refuses it once it changes. A tool
  // marked as changed loses its pin either way: confirming again is allowing the new one.
  const every = allowed.has(Constants.mcp_all);
  const definitions = prior.definitions.filter(
    (pin) => (every || allowed.has(pin.tool)) && !marked.has(pin.tool),
  );
  return definitions.length ? { definitions } : {};
}

/**
 * Names what the owner was shown: the subject, its configuration, what is on offer, and which
 * allowed tools were marked as changed. A dialog opened before a tool was marked cannot
 * confirm past the mark; it is told the offer changed and reads it again.
 */
function offerDigest(
  /** The subject, or for a schedule that is not stored yet, its owner and agent. */
  identity: object,
  configRevision: number,
  targets: readonly RunGrantTarget[],
  changed: Record<string, string[]>,
  tools: readonly RunGrantToolSelection[],
  workspaces?: string,
  /** The grant names its tools, so an offer read as one of the whole agent is not this one. */
  listed = false,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        identity,
        configRevision,
        targets,
        // Left out while nothing is marked, so an offer made before marks existed still holds.
        ...(Object.keys(changed).length > 0 && { changed }),
        // Likewise for an offer with no other tools to choose from.
        ...(tools.length > 0 && { tools }),
        ...(workspaces !== undefined && { workspaces }),
        ...(listed && { listed }),
      }),
    )
    .digest('hex');
}

export type GrantOfferOptions = {
  signal?: AbortSignal;
  /** Proposed schedule roots. Undefined means use the stored scope, if any. */
  codeWorkspaces?: CodeWorkspaceSelection[] | null;
};

export function grantWorkspaceDigest(selections: CodeWorkspaceSelection[] | null): string {
  return createHash('sha256')
    .update(JSON.stringify(selections && canonicalizeCodeWorkspaceSelections(selections)))
    .digest('hex');
}

function workspaceScope(
  proposed: GrantOfferOptions['codeWorkspaces'],
  stored?: GrantOfferOptions['codeWorkspaces'],
): string | undefined {
  const selections = proposed === undefined ? stored : proposed;
  if (selections === undefined || selections === null)
    return selections === null ? grantWorkspaceDigest(null) : undefined;
  const parsed = codeWorkspaceDefaultsSchema.safeParse(selections);
  if (!parsed.success) throw new RunGrantError('consent_invalid');
  return grantWorkspaceDigest(parsed.data);
}

export interface RunGrantService<Identity extends RunGrantIdentity = ScheduledMCPIdentity> {
  view: (identity: Identity, options?: GrantOfferOptions) => Promise<RunGrantView>;
  /** The offer for a subject that is not stored yet. */
  draft: (identity: Identity, options?: GrantOfferOptions) => Promise<RunGrantView>;
  /**
   * The grant for a subject about to be created, or for a stored one that an edit is moving
   * to another agent: either way it is chosen from the offer for the agent alone. Stores
   * nothing. `revision` is the subject's configuration generation the grant is made for:
   * zero for a new subject, the one the edit makes for a stored one.
   */
  grant: (
    identity: Identity,
    input: ScheduleAuthorization,
    options?: GrantOfferOptions & { revision?: number },
  ) => Promise<RunGrant<Identity>>;
  /**
   * The grant an edit of a stored subject carries, chosen from the subject's own offer like
   * a confirmation and checked the same way. Stores nothing: the caller writes it with the
   * edit, for the configuration generation (`revision`) that edit makes.
   */
  renew: (
    identity: Identity,
    input: ConfirmRunGrant,
    revision: number,
    options?: GrantOfferOptions,
  ) => Promise<{
    enrollment: RunGrant<Identity>;
    /**
     * The stored grant the new one was decided against, `null` where there was none. The
     * caller's write must be refused unless that is still what is stored, untouched: a
     * revocation, another confirmation, or a pin or mark a run added since would be lost.
     */
    basis: RunGrant<Identity> | null;
  }>;
  /**
   * As `renew`, for an edit that chooses nothing: the stored grant is carried on as it stands,
   * narrowed to what is still on offer, for as long as its owner chose. Refused where there is
   * no grant to carry on, or it is not the one, or the offer not the one, the owner was shown.
   */
  extend: (
    identity: Identity,
    input: RenewRunGrant,
    revision: number,
    options?: GrantOfferOptions,
  ) => Promise<{ enrollment: RunGrant<Identity>; basis: RunGrant<Identity> }>;
  confirm: (
    identity: Identity,
    input: ConfirmRunGrant,
    options?: { signal?: AbortSignal },
  ) => Promise<RunGrantView>;
  revoke: (identity: Identity, revision: string) => Promise<void>;
  /**
   * Starts the stored grant's lifetime again, for an owner who has just signed in. Only a grant
   * that would be in force had its time not run out is renewed, for as long as it was made for
   * and at most what there is now; what it allows does not change. `null` where it is left
   * alone; `renewed` is false where it already ends as late.
   */
  refresh: (
    identity: Identity,
    options?: { signal?: AbortSignal },
  ) => Promise<{
    revision: string;
    /** When it ended before. */
    endedAtMs: number;
    expiresAtMs: number;
    renewed: boolean;
  } | null>;
  /** Whether this schedule has no grant and its MCP tools are refused until it gets one. */
  requiresGrant: (identity: Identity) => Promise<boolean>;
  authority: RunGrantAuthority<Identity>;
}

export function createRunGrantService<Identity extends RunGrantIdentity = ScheduledMCPIdentity>(
  deps: RunGrantServiceDeps<Identity>,
): RunGrantService<Identity> {
  const now = deps.now ?? Date.now;
  const denial = (reason: RunGrantFailureReason) => ({
    state: 'denied' as const,
    failure: failureFixtures[reason],
  });
  /** Field by field, whatever the subject: its id, owner, tenant and agent must all agree. */
  const fields = (identity: Identity): string =>
    JSON.stringify(Object.entries(identity).sort(([a], [b]) => (a < b ? -1 : Number(a > b))));
  const identityMatches = (a: Identity, b: Identity): boolean =>
    a.invocationMode === 'delegated' && fields(a) === fields(b);

  /**
   * A grant that covers the agents' other tools covers the whole run, so it can be made for
   * the whole agent, unless its subject has it name them. One that limits MCP tools only
   * lists them.
   */
  const standing = deps.resolveTools != null && deps.listed !== true;

  /**
   * What each view offered beyond the MCP targets it lists, for the confirmation of it: the
   * agents' other tools, and every declared server the agents use. `servers` includes one
   * selected as a whole, which is not listed to tick but is part of the whole agent: a grant
   * of the whole agent holds a consent for it like any other, for its credentials.
   */
  const offers = new WeakMap<
    RunGrantView,
    {
      others: readonly RunGrantToolSelection[];
      servers: readonly RunGrantTarget[];
      enrollment?: RunGrant<Identity> | null;
      used?: readonly string[];
      groups?: RunGrantGroups;
    }
  >();

  /** `timeless` judges the grant as if its time had not run out. */
  async function assess(
    identity: Identity,
    options: GrantOfferOptions,
    timeless: boolean,
  ): Promise<RunGrantView> {
    options.signal?.throwIfAborted();
    const [snapshot, limits, allowed, approval, renews] = await Promise.all([
      deps.storage.readRunGrant(identity),
      deps.getLimits(identity),
      deps.canUse(identity, options),
      deps.canPause?.(identity) ?? false,
      deps.signIn?.renews(identity) ?? false,
    ]);
    if (!snapshot) throw new RunGrantError('consent_not_found');
    if (snapshot.agentId !== identity.agentId) throw new RunGrantError('consent_changed');
    const enrollment = snapshot.enrollment;
    const selections =
      options.codeWorkspaces === undefined ? snapshot.codeWorkspaces : options.codeWorkspaces;
    const scope = workspaceScope(selections);
    const whole = enrollment?.everything === true;
    const lifetime = enrollment ? grantLifetime(enrollment) : null;
    const expiresAtMs = lifetime ? lifetime.expiresAtMs : null;
    let state: RunGrantView['state'] = 'active';
    if (!enrollment) state = 'missing';
    else if (lifetime!.revoked) state = 'revoked';
    else if (!timeless && expiresAtMs! <= now()) state = 'expired';
    else if (
      enrollment.scheduleRevision !== snapshot.configRevision ||
      (enrollment.version === 2 ? enrollment.workspaceDigest : undefined) !== scope ||
      enrollment.consents.some((c) => !identityMatches(c.identity, identity))
    )
      state = 'changed';
    const granted: RunGrantTarget[] =
      enrollment?.consents.map(({ resource, permittedTools, policyRevision }) => ({
        resource,
        permittedTools,
        policyRevision,
      })) ?? [];
    const allowedByServer = allowedTools(granted);
    const changedByServer = changedTools(enrollment?.consents ?? []);
    const askingByServer = askingTools(enrollment?.consents ?? []);
    let allowedOther = toolNames(enrollment?.tools ?? []);
    // A run uses none of these where a grant names its tools.
    if (deps.listed === true) allowedOther = allowedOther.filter((key) => !isUnclearGrantItem(key));
    let groups: RunGrantGroups | undefined;
    let offeredOther: readonly RunGrantToolSelection[] = [];
    let servers: readonly RunGrantTarget[] = [];
    let used: readonly string[] = [];
    const required = !enrollment && requiresGrant(limits, snapshot, now());
    const requireAfterMs =
      !enrollment && limits.enabled && !required ? (limits.requireAfterMs ?? null) : null;
    // The whole agent is allowed as it becomes: a changed definition is not held back.
    if (state === 'active' && !whole && Object.keys(changedByServer).length > 0) state = 'changed';
    let targets = granted;
    let offer: RunGrantView['offer'] = null;
    if (snapshot.compatible === false) {
      return {
        state: 'unsupported',
        revision: null,
        expiresAtMs: null,
        targets: [],
        allowed: {},
        changed: {},
        asking: {},
        tools: { offered: [], allowed: [] },
        everything: false,
        approval,
        required: false,
        requireAfterMs: null,
        offer: null,
      };
    }
    if (allowed && limits.enabled && deps.resolveEnrollment) {
      let resolved: readonly RunGrantTarget[];
      try {
        [servers, offeredOther, used, groups] = await Promise.all([
          deps.resolveEnrollment(identity, options),
          deps.resolveTools?.(identity, options) ?? [],
          deps.resolveServers?.(identity, options) ?? [],
          deps.resolveGroups?.(identity, options),
        ]);
        offeredOther = keepUnread(offeredOther, enrollment, groups, now());
        // A group the grant holds as a whole allows each of its tools on offer.
        if (groups)
          allowedOther = [
            ...new Set([
              ...allowedOther,
              ...toolNames(heldTools(offeredOther, enrollment, groups)),
            ]),
          ].sort();
        groups = await nameKept(groups, [...allowedOther, ...toolNames(offeredOther)]);
        resolved = servers;
      } catch (error) {
        if (!(error instanceof RunGrantError) || !enrollment) throw error;
        return {
          state: 'changed',
          revision: enrollment.revision,
          expiresAtMs,
          targets,
          allowed: allowedByServer,
          changed: changedByServer,
          asking: askingByServer,
          tools: { offered: [], allowed: allowedOther },
          everything: whole,
          approval,
          required,
          requireAfterMs,
          offer: null,
        };
      }
      // Nothing the owner could allow: no MCP tool on a declared server, no other tool, and
      // not a grant that can be made for the whole agent whatever it has.
      // A server in use that cannot be offered is something to look into, not nothing.
      const bare = resolved.length === 0 && offeredOther.length === 0 && !leftOut(groups);
      if (bare && !standing && (deps.listed !== true || (!enrollment && used.length === 0)))
        return {
          state: enrollment ? 'changed' : 'unsupported',
          revision: enrollment?.revision ?? null,
          expiresAtMs,
          targets,
          allowed: allowedByServer,
          changed: changedByServer,
          asking: askingByServer,
          tools: { offered: [], allowed: allowedOther },
          everything: whole,
          approval,
          required,
          requireAfterMs,
          offer: null,
        };
      targets = canonicalTargets(resolved, { empty: true });
      const digest = offerDigest(
        identity,
        snapshot.configRevision,
        targets,
        changedByServer,
        offeredOther,
        scope,
        deps.listed,
      );
      offer = {
        digest,
        ...(scope !== undefined && { workspaceDigest: scope }),
        maxLifetimeHours: limits.maxLifetimeHours,
        ...(renews && { renewsFromHours: renewalFloorHours(limits.maxLifetimeHours) }),
        ...(standing && { everything: true as const }),
      };
      // A whole-agent grant holds consents for servers that are not listed to tick, so its
      // recipients are compared with every server in use, not only the listed ones.
      const covered = whole
        ? keepsResources(canonicalTargets(servers, { empty: true }), granted, used)
        : coversGrant(targets, granted);
      if (state === 'active' && !covered) state = 'changed';
      if (state === 'active' && limits.declaredServers?.length) {
        const bound = new Set(granted.map(({ resource }) => resource.serverName));
        const missing = new Set(
          limits.declaredServers.filter((name) => used.includes(name) && !bound.has(name)),
        );
        if (missing.size) {
          const read = createGrantItemReader(used);
          if (
            whole ||
            allowedOther.some((key) => {
              const item = read(key);
              return (item.kind === 'mcp' || item.kind === 'server') && missing.has(item.server);
            })
          )
            state = 'changed';
        }
      }
    } else if (!enrollment) state = 'unsupported';
    options.signal?.throwIfAborted();
    const listed = canonicalTargets(servers, { empty: true });
    const held =
      deps.extends === true && offer
        ? heldGrant({
            snapshot,
            scope,
            groups,
            others: offeredOther,
            maxLifetimeHours: limits.maxLifetimeHours,
          })
        : null;
    const renewable =
      state === 'active' &&
      offer?.renewsFromHours != null &&
      enrollment != null &&
      // Made before its subject had to name its tools: it runs out, for its owner to name them.
      !(deps.listed === true && (enrollment.everything === true || holdsGroup(enrollment.tools))) &&
      grantLength(enrollment) >= offer.renewsFromHours * HOUR_MS;
    const result: RunGrantView = {
      state,
      revision: enrollment?.revision ?? null,
      expiresAtMs,
      ...(renewable && { renewsOnSignIn: true as const }),
      targets,
      allowed: allowedByServer,
      changed: changedByServer,
      asking: askingByServer,
      tools: {
        offered: toolNames(offeredOther),
        allowed: allowedOther,
        ...(deps.listed === true && {
          kept: keptTools(offeredOther, heldTools(offeredOther, enrollment, groups)),
        }),
        ...(used.length > 0 && { servers: [...used] }),
        ...shownGroups(groups, [...allowedOther, ...toolNames(offeredOther)], used),
      },
      everything: whole,
      approval,
      required,
      requireAfterMs,
      offer,
      ...(held && {
        renewal: {
          lifetimeHours: held.lifetimeHours,
          tools: toolNames(held.others),
          ...(held.untilMs !== undefined && { expiresAtMs: held.untilMs }),
        },
      }),
      ...(selections !== undefined && { codeWorkspaces: selections }),
    };
    offers.set(result, { others: offeredOther, servers: listed, used, groups, enrollment });
    return result;
  }

  const view = (identity: Identity, options: GrantOfferOptions = {}): Promise<RunGrantView> =>
    assess(identity, options, false);

  /** A grant for what the owner chose, from now for the lifetime they chose. */
  function build(input: {
    identity: Identity;
    configRevision: number;
    lifetimeHours: number;
    /** An end the grant may not outlast, whatever its lifetime. */
    untilMs?: number;
    chosen: readonly RunGrantTarget[];
    others: readonly RunGrantToolSelection[];
    asking: Record<string, string[]>;
    prior?: readonly RunGrantConsent<Identity>[];
    /** The whole agent: `chosen` is every server on offer, and nothing else is listed. */
    everything?: boolean;
    workspaceDigest?: string;
  }): RunGrant<Identity> {
    if (
      input.others.length > MAX_RUN_GRANT_AGENTS ||
      input.others.some(({ tools }) => tools.length > MAX_RUN_GRANT_ITEMS)
    )
      throw new RunGrantError('consent_limit');
    const grantedAtMs = now();
    const absoluteExpiresAtMs = Math.min(
      grantedAtMs + input.lifetimeHours * 3_600_000,
      input.untilMs ?? Infinity,
    );
    const revision = randomUUID();
    return {
      ...(input.workspaceDigest === undefined
        ? { version: 1 as const }
        : { version: 2 as const, workspaceDigest: input.workspaceDigest }),
      revision,
      scheduleRevision: input.configRevision,
      consents: input.chosen.map((target) => ({
        ...target,
        // The whole agent is allowed as it becomes, so it holds no pin or mark to refuse by.
        ...(input.everything !== true &&
          carriedPins(
            target,
            input.prior?.find((prior) => prior.resource.serverName === target.resource.serverName),
          )),
        identity: input.identity,
        id: randomUUID(),
        revision,
        grantedAtMs,
        absoluteExpiresAtMs,
        revokedAtMs: null,
        ...(input.asking[target.resource.serverName] && {
          askTools: input.asking[target.resource.serverName],
        }),
      })),
      ...(input.others.length > 0 && { tools: [...input.others] }),
      ...(input.everything === true && { everything: true as const }),
      // The grant's own lifetime: one that allows no MCP server has no consent to carry it.
      grantedAtMs,
      absoluteExpiresAtMs,
      revokedAtMs: null,
    };
  }

  /** Within what the operator allows a grant to last. */
  const validLifetime = (hours: number, maxLifetimeHours: number): boolean =>
    Number.isInteger(hours) && hours >= 1 && hours <= maxLifetimeHours;

  /**
   * What the owner could allow a schedule that is not stored yet. There is no grant, edit or
   * mark to read, so the offer is bound to the owner and the agent alone.
   */
  async function draft(identity: Identity, options: GrantOfferOptions = {}): Promise<RunGrantView> {
    options.signal?.throwIfAborted();
    const [limits, allowed, approval, renews] = await Promise.all([
      deps.getLimits(identity),
      deps.canUse(identity, options),
      deps.canPause?.(identity) ?? false,
      deps.signIn?.renews(identity) ?? false,
    ]);
    if (!allowed) throw new RunGrantError('consent_forbidden');
    const none: RunGrantView = {
      state: 'unsupported',
      revision: null,
      expiresAtMs: null,
      targets: [],
      allowed: {},
      changed: {},
      asking: {},
      tools: { offered: [], allowed: [] },
      everything: false,
      approval,
      required: false,
      requireAfterMs: null,
      offer: null,
    };
    if (!limits.enabled || !deps.resolveEnrollment) return none;
    const [servers, others, used, groups] = await Promise.all([
      deps.resolveEnrollment(identity, options),
      deps.resolveTools?.(identity, options) ?? [],
      deps.resolveServers?.(identity, options) ?? [],
      deps.resolveGroups?.(identity, options),
    ]);
    const resolved = servers;
    if (resolved.length === 0 && others.length === 0 && !standing && !leftOut(groups)) return none;
    const targets = canonicalTargets(resolved, { empty: true });
    const subject = {
      ownerId: identity.ownerId,
      tenantId: identity.tenantId,
      agentId: identity.agentId,
    };
    const scope = workspaceScope(options.codeWorkspaces);
    const result: RunGrantView = {
      ...none,
      state: 'missing',
      ...(options.codeWorkspaces !== undefined && { codeWorkspaces: options.codeWorkspaces }),
      targets,
      tools: {
        offered: toolNames(others),
        allowed: [],
        ...(used.length > 0 && { servers: [...used] }),
        ...shownGroups(groups, toolNames(others), used),
      },
      offer: {
        digest: offerDigest(subject, 0, targets, {}, others, scope, deps.listed),
        ...(scope !== undefined && { workspaceDigest: scope }),
        maxLifetimeHours: limits.maxLifetimeHours,
        ...(renews && { renewsFromHours: renewalFloorHours(limits.maxLifetimeHours) }),
        ...(standing && { everything: true as const }),
      },
    };
    offers.set(result, { others, servers: canonicalTargets(servers, { empty: true }) });
    return result;
  }

  /**
   * The grant for a schedule about to be created, from the owner's choice of its draft offer.
   * Nothing is stored: the caller writes it in the same insert as the schedule.
   */
  async function grant(
    identity: Identity,
    input: ScheduleAuthorization,
    options: GrantOfferOptions & { revision?: number } = {},
  ): Promise<RunGrant<Identity>> {
    const current = await draft(identity, options);
    if (!current.offer) throw new RunGrantError('consent_unavailable');
    if (
      input.offerDigest !== current.offer.digest ||
      input.workspaceDigest !== current.offer.workspaceDigest
    )
      throw new RunGrantError('consent_changed');
    if (!validLifetime(input.lifetimeHours, current.offer.maxLifetimeHours))
      throw new RunGrantError('consent_invalid');
    const everything = input.everything === true;
    if (everything && current.offer.everything !== true) throw new RunGrantError('consent_invalid');
    const offered = offers.get(current);
    const chosen = everything
      ? (offered?.servers ?? [])
      : selectAllowed(current.targets, input.allow);
    const others = everything ? [] : selectTools(offered?.others ?? [], input.tools ?? []);
    if (
      options.codeWorkspaces != null &&
      !(everything || others.some(({ tools }) => tools.includes(Tools.execute_code)))
    )
      throw new RunGrantError('consent_invalid');
    const asking = selectAsking(chosen, input.ask ?? {}, {}, everything);
    // Something must be allowed, and a tool nobody can approve would only ever be refused.
    if (
      (!everything && chosen.length === 0 && others.length === 0) ||
      (!current.approval && Object.keys(asking).length > 0)
    )
      throw new RunGrantError('consent_invalid');
    options.signal?.throwIfAborted();
    return build({
      identity,
      configRevision: options.revision ?? 0,
      workspaceDigest: workspaceScope(options.codeWorkspaces),
      lifetimeHours: input.lifetimeHours,
      chosen,
      others,
      asking,
      everything,
    });
  }

  /** The stored subject and its offer, held to be the ones the owner was shown. */
  async function checked(
    identity: Identity,
    input: Pick<ConfirmRunGrant, 'offerDigest' | 'workspaceDigest' | 'expectedRevision'>,
    options: GrantOfferOptions,
  ) {
    if (!(await deps.canUse(identity, options))) throw new RunGrantError('consent_forbidden');
    const current = await view(identity, options);
    if (!current.offer) throw new RunGrantError('consent_unavailable');
    if (
      input.offerDigest !== current.offer.digest ||
      input.workspaceDigest !== current.offer.workspaceDigest ||
      input.expectedRevision !== current.revision
    )
      throw new RunGrantError('consent_changed');
    const snapshot = await deps.storage.readRunGrant(identity);
    if (!snapshot) throw new RunGrantError('consent_not_found');
    // The grant the owner saw is checked on this read too. The digest does not name it, so a
    // revocation or another confirmation landing since the view would otherwise pass here
    // and become what the new grant is taken to replace.
    if ((snapshot.enrollment?.revision ?? null) !== input.expectedRevision)
      throw new RunGrantError('consent_changed');
    const { others: offered = [], servers = [], used = [], groups } = offers.get(current) ?? {};
    // Recompute the digest with the final observed row so an edit cannot reuse an old offer.
    const scope = workspaceScope(options.codeWorkspaces, snapshot.codeWorkspaces);
    const digest = offerDigest(
      identity,
      snapshot.configRevision,
      current.targets,
      changedTools(snapshot.enrollment?.consents ?? []),
      offered,
      scope,
      deps.listed,
    );
    if (digest !== input.offerDigest) throw new RunGrantError('consent_changed');
    return { current, offer: current.offer, snapshot, offered, servers, used, groups, scope };
  }

  /** The grant a confirmation asks for, checked against the stored subject. Stores nothing. */
  async function decide(
    identity: Identity,
    input: ConfirmRunGrant,
    options: GrantOfferOptions = {},
  ): Promise<{ enrollment: RunGrant<Identity>; snapshot: RunGrantSnapshot<Identity> }> {
    const { current, offer, snapshot, offered, servers, groups, scope } = await checked(
      identity,
      input,
      options,
    );
    if (!validLifetime(input.lifetimeHours, offer.maxLifetimeHours))
      throw new RunGrantError('consent_invalid');
    const everything = input.everything === true;
    if (everything && offer.everything !== true) throw new RunGrantError('consent_invalid');
    const chosen = everything ? servers : selectAllowed(current.targets, input.allow);
    let others: RunGrantToolSelection[] = [];
    if (!everything)
      // A choice that does not say keeps what each agent is allowed, for the tools still on offer.
      others = input.tools
        ? selectTools(offered, input.tools)
        : heldTools(offered, snapshot.enrollment, groups);
    // A grant allows something: the whole agent, an MCP tool, or one of the other tools.
    if (!everything && chosen.length === 0 && others.length === 0)
      throw new RunGrantError('consent_invalid');
    if (
      current.codeWorkspaces != null &&
      !(everything || others.some(({ tools }) => tools.includes(Tools.execute_code)))
    )
      throw new RunGrantError('consent_invalid');
    const stored = askingTools(snapshot.enrollment?.consents ?? []);
    const asking = selectAsking(chosen, input.ask, stored, everything);
    // A tool nobody can approve would only ever be refused. Say so now, not at 3 a.m. One the
    // grant already asks about may stay: it is refused until pausing works again, and making
    // it run unattended instead is for the owner to choose.
    if (
      !current.approval &&
      Object.entries(asking).some(([serverName, tools]) =>
        tools.some((tool) => !stored[serverName]?.includes(tool)),
      )
    )
      throw new RunGrantError('consent_invalid');
    options.signal?.throwIfAborted();
    const enrollment = build({
      identity,
      configRevision: snapshot.configRevision,
      workspaceDigest: scope,
      lifetimeHours: input.lifetimeHours,
      untilMs: wholeUntil(others, snapshot.enrollment, groups),
      chosen,
      others,
      asking,
      prior: snapshot.enrollment?.consents,
      everything,
    });
    return { enrollment, snapshot };
  }

  async function confirm(
    identity: Identity,
    input: ConfirmRunGrant,
    options: { signal?: AbortSignal } = {},
  ): Promise<RunGrantView> {
    const { enrollment, snapshot } = await decide(identity, input, options);
    const committed = await deps.storage.confirmRunGrant({
      identity,
      expectedRevision: input.expectedRevision,
      expectedConfigRevision: snapshot.configRevision,
      enrollment,
      // A pin or mark a run adds after this read is neither carried nor shown to the owner.
      basis: snapshot.enrollment,
    });
    if (!committed) throw new RunGrantError('consent_changed');
    return view(identity, options);
  }

  async function renew(
    identity: Identity,
    input: ConfirmRunGrant,
    revision: number,
    options: GrantOfferOptions = {},
  ): Promise<{
    enrollment: RunGrant<Identity>;
    basis: RunGrant<Identity> | null;
  }> {
    const { enrollment, snapshot } = await decide(identity, input, options);
    return {
      enrollment: { ...enrollment, scheduleRevision: revision },
      basis: snapshot.enrollment ?? null,
    };
  }

  async function extend(
    identity: Identity,
    input: RenewRunGrant,
    revision: number,
    options: GrantOfferOptions = {},
  ): Promise<{ enrollment: RunGrant<Identity>; basis: RunGrant<Identity> }> {
    const { offer, snapshot, offered, groups, scope } = await checked(identity, input, options);
    const basis = snapshot.enrollment;
    const held = heldGrant({
      snapshot,
      scope,
      groups,
      others: offered,
      maxLifetimeHours: offer.maxLifetimeHours,
    });
    if (!basis || !held) throw new RunGrantError('consent_changed');
    options.signal?.throwIfAborted();
    const enrollment = build({
      identity,
      configRevision: revision,
      workspaceDigest: scope,
      lifetimeHours: held.lifetimeHours,
      untilMs: held.untilMs,
      chosen: [],
      others: held.others,
      asking: {},
    });
    return { enrollment, basis };
  }

  const refresh: RunGrantService<Identity>['refresh'] = async (identity, options = {}) => {
    if (!deps.signIn) return null;
    const found = await assess(identity, options, true);
    const enrollment = offers.get(found)?.enrollment;
    if (!found.renewsOnSignIn || !found.offer || !enrollment) return null;
    const grantedAtMs = now();
    const { revision } = enrollment;
    const stored = grantLifetime(enrollment).expiresAtMs;
    const length = Math.min(grantLength(enrollment), found.offer.maxLifetimeHours * HOUR_MS);
    const absoluteExpiresAtMs = grantedAtMs + length;
    // Someone who signs in twice in a row has little to gain from a second write. A short grant
    // counts less as little, or it could never renew before it ends.
    if (absoluteExpiresAtMs - stored < Math.min(HOUR_MS, length / 24))
      return { revision, endedAtMs: stored, expiresAtMs: stored, renewed: false };
    options.signal?.throwIfAborted();
    const renewed = await deps.signIn.extend({
      identity,
      basis: enrollment,
      grantedAtMs,
      absoluteExpiresAtMs,
    });
    return renewed
      ? { revision, endedAtMs: stored, expiresAtMs: absoluteExpiresAtMs, renewed }
      : null;
  };

  async function revoke(identity: Identity, revision: string): Promise<void> {
    // Revocation remains available after access, resource configuration or agent changes.
    if (!(await deps.storage.revokeRunGrant(identity, revision)))
      throw new RunGrantError('consent_changed');
  }

  async function requiresGrantFor(identity: Identity): Promise<boolean> {
    const [snapshot, limits] = await Promise.all([
      deps.storage.readRunGrant(identity),
      deps.getLimits(identity),
    ]);
    return (
      snapshot != null &&
      snapshot.compatible !== false &&
      snapshot.enrollment == null &&
      requiresGrant(limits, snapshot, now())
    );
  }

  /**
   * The server a call names, as the operator declares it and the agents use it now. A denial
   * when it is no longer either, or is declared for another recipient than the call names.
   */
  const liveTarget = async (
    request: Parameters<RunGrantAuthority<Identity>['authorize']>[0],
    options: { signal?: AbortSignal },
  ): Promise<RunGrantTarget | ReturnType<typeof denial>> => {
    let targets: RunGrantTarget[];
    try {
      targets = canonicalTargets(await deps.resolveEnrollment!(request.identity, options));
    } catch (error) {
      if (error instanceof RunGrantError)
        return denial(error.code === 'consent_forbidden' ? 'rbac_denied' : 'binding_mismatch');
      throw error;
    }
    const target = targets.find((t) => t.resource.serverName === request.resource.serverName);
    return target && sameResource(target.resource, request.resource)
      ? target
      : denial('binding_mismatch');
  };

  function authorized(consent: RunGrantConsent<Identity>, validUntilMs: number, approval = false) {
    return {
      state: 'authorized' as const,
      consentId: consent.id,
      consentRevision: consent.revision,
      policyRevision: consent.policyRevision,
      validUntilMs,
      ...(approval && { approvalRequired: true as const }),
    };
  }

  const authority: RunGrantAuthority<Identity> = {
    async lookupConsent(identity, resource, options) {
      options.signal?.throwIfAborted();
      const enrollment = options.pending ?? (await deps.storage.readRunGrant(identity))?.enrollment;
      const consent = enrollment?.consents.find(
        (c) => c.resource.serverName === resource.serverName,
      );
      if (!consent) return { state: 'missing' };
      return {
        state: 'found',
        consent,
        ...(enrollment!.everything === true && { everything: true as const }),
      };
    },
    async standing(request, options) {
      if (options.signal?.aborted) return { state: 'cancelled' };
      const [snapshot, allowed, mcp, limits] = await Promise.all([
        deps.storage.readRunGrant(request.identity),
        deps.canUse(request.identity, options),
        deps.canUseMCP?.(request.identity, options) ?? true,
        deps.getLimits(request.identity),
      ]);
      if (options.signal?.aborted) return { state: 'cancelled' };
      if (!limits.enabled) return denial('provider_missing');
      if (!allowed || !mcp) return denial('rbac_denied');
      if (limits.declaredServers?.includes(request.serverName)) return denial('binding_mismatch');
      const enrollment = snapshot?.enrollment;
      if (!enrollment || snapshot!.compatible === false) return denial('consent_missing');
      const lifetime = grantLifetime(enrollment);
      if (lifetime.revoked) return denial('consent_revoked');
      if (now() >= lifetime.expiresAtMs) return denial('consent_expired');
      /** The whole agent, or the tool listed for the agent among its other tools. */
      const covered =
        enrollment.everything === true ||
        (request.listed != null &&
          enrollment.tools?.some(
            ({ agentId, tools }) =>
              agentId === request.listed!.agentId &&
              request.listed!.keys.some((key) => tools.includes(key)),
          ) === true);
      if (!covered) return denial('tool_policy_denied');
      if (
        enrollment.revision !== request.revision ||
        (!snapshot!.enabled && request.stage !== 'activation' && request.manual !== true) ||
        snapshot!.agentId !== request.identity.agentId ||
        enrollment.scheduleRevision !== snapshot!.configRevision
      )
        return denial('binding_mismatch');
      return { state: 'authorized' };
    },
    async authorize(request, check) {
      const { pending } = check;
      const replaces = pending?.replaces;
      const options = pending ? { signal: check.signal } : check;
      if (options.signal?.aborted) return { state: 'cancelled' };
      if (
        pending &&
        (request.stage !== 'activation' ||
          pending.scheduleRevision !== (replaces ? replaces.configRevision + 1 : 0) ||
          !('scheduleId' in request.identity) ||
          request.resource.credentialMode !== 'resource_bearer' ||
          request.definitions != null)
      )
        return denial('binding_mismatch');
      const [snapshot, allowed, mcp, limits] = await Promise.all([
        pending && !replaces ? null : deps.storage.readRunGrant(request.identity),
        deps.canUse(request.identity, options),
        deps.canUseMCP?.(request.identity, options) ?? true,
        deps.getLimits(request.identity),
      ]);
      if (options.signal?.aborted) return { state: 'cancelled' };
      if (!limits.enabled || !deps.resolveEnrollment) return denial('provider_missing');
      if (!allowed || !mcp) return denial('rbac_denied');
      // A replacement may renew expired consent or change agents. Only the original
      // row and grant must still be current, including after the bearer lookup.
      if (
        replaces &&
        (!snapshot ||
          snapshot.compatible === false ||
          snapshot.agentId !== replaces.agentId ||
          snapshot.configRevision !== replaces.configRevision ||
          (snapshot.enrollment?.revision ?? null) !== replaces.revision)
      )
        return denial('binding_mismatch');
      const enrollment = pending ?? snapshot?.enrollment;
      const consent = enrollment?.consents.find(
        (c) => c.resource.serverName === request.resource.serverName,
      );
      if (!consent) {
        // A declared server the agents took up after a grant of the whole agent was made has
        // no consent stored. The grant covers it all the same: its recipient is the one the
        // operator declares now, and the grant's own lifetime and binding are what is checked.
        if (pending || enrollment?.everything !== true) return denial('consent_missing');
        const lifetime = grantLifetime(enrollment);
        if (lifetime.revoked) return denial('consent_revoked');
        if (request.resource.credentialMode === 'browser_bearer') return denial('unsupported_mode');
        if (now() >= lifetime.expiresAtMs) return denial('consent_expired');
        if (
          (!snapshot!.enabled && request.stage !== 'activation' && request.manual !== true) ||
          snapshot!.agentId !== request.identity.agentId ||
          enrollment.scheduleRevision !== snapshot!.configRevision
        )
          return denial('binding_mismatch');
        if (!request.selection.tools.length) return denial('tool_policy_denied');
        const target = await liveTarget(request, options);
        if ('state' in target) return target;
        if (options.signal?.aborted) return { state: 'cancelled' };
        return {
          state: 'authorized',
          consentId: enrollment.revision,
          consentRevision: enrollment.revision,
          policyRevision: target.policyRevision,
          validUntilMs: lifetime.expiresAtMs,
        };
      }
      if (consent.revokedAtMs != null) return denial('consent_revoked');
      if (request.resource.credentialMode === 'browser_bearer') return denial('unsupported_mode');
      if (now() >= consent.absoluteExpiresAtMs) return denial('consent_expired');
      if (
        (!pending &&
          ((!snapshot!.enabled && request.stage !== 'activation' && request.manual !== true) ||
            snapshot!.agentId !== request.identity.agentId ||
            enrollment!.scheduleRevision !== snapshot!.configRevision)) ||
        !identityMatches(consent.identity, request.identity) ||
        !sameResource(consent.resource, request.resource)
      )
        return denial('binding_mismatch');
      const target = await liveTarget(request, options);
      if ('state' in target) return target;
      if (!sameResource(target.resource, consent.resource)) return denial('binding_mismatch');
      /**
       * A grant of the whole agent allows whatever its agents have on the servers it was made
       * for: a tool or an agent added since, or a selection of every tool on the server, which
       * no list names. A definition that changed is not held back: such a grant is stored
       * with no pin or mark, and none is added to it.
       */
      const whole = enrollment!.everything === true;
      const selection = consent.permittedTools.find((s) => s.agentId === request.selection.agentId);
      const currentSelection = target.permittedTools.find(
        (s) => s.agentId === request.selection.agentId,
      );
      if (!request.selection.tools.length) return denial('tool_policy_denied');
      // Granted and still selected, each by name or through a selection of the whole server.
      if (
        !whole &&
        request.selection.tools.some(
          (tool) => !covers(selection, tool) || !covers(currentSelection, tool),
        )
      )
        return denial('tool_policy_denied');
      // The probe cannot admit or pin against an unsaved grant. The writer commits
      // the grant and schedule together after all readiness checks finish.
      if (pending) {
        if (options.signal?.aborted) return { state: 'cancelled' };
        const lifetime = grantLifetime(pending);
        if (lifetime.revoked) return denial('consent_revoked');
        let validUntilMs = lifetime.expiresAtMs;
        for (const item of pending.consents) {
          if (
            item.revision !== pending.revision ||
            !identityMatches(item.identity, request.identity)
          )
            return denial('binding_mismatch');
          validUntilMs = Math.min(validUntilMs, item.absoluteExpiresAtMs);
        }
        if (now() >= validUntilMs) return denial('consent_expired');
        return authorized(consent, validUntilMs);
      }
      const live = Object.entries(request.definitions ?? {}).filter(([tool]) =>
        request.selection.tools.includes(tool),
      );
      const pinned = (source: RunGrantConsent<Identity>, tool: string, digest: string) =>
        !source.changedTools?.includes(tool) &&
        source.definitions?.find((pin) => pin.tool === tool)?.digest === digest;
      const grant = { identity: request.identity, revision: enrollment!.revision };
      /** Marks every tool `source` pins to a definition other than the one this request saw. */
      const markDisagreements = async (source: RunGrantConsent<Identity>): Promise<boolean> => {
        const tools = live
          .filter(([tool, digest]) =>
            source.definitions?.some((pin) => pin.tool === tool && pin.digest !== digest),
          )
          .map(([tool]) => tool);
        await Promise.all(
          tools.map((tool) =>
            deps.storage.flagRunGrantTool({ ...grant, consentId: consent.id, tool }),
          ),
        );
        return tools.length > 0;
      };
      if (live.some(([tool]) => consent.changedTools?.includes(tool)))
        return denial('binding_mismatch');
      if (await markDisagreements(consent)) return denial('binding_mismatch');
      if (options.signal?.aborted) return { state: 'cancelled' };
      // The grant was read a moment ago. Admission checks the marks and pins again in the same
      // write, so a mark or a first pin stored since then refuses this use as well.
      const admitted = await deps.storage.admitRunGrant({
        identity: request.identity,
        expectedConfigRevision: snapshot!.configRevision,
        revision: enrollment!.revision,
        consentId: consent.id,
        requireEnabled: request.stage !== 'activation' && request.manual !== true,
        ...(live.length > 0 && !whole && { definitions: Object.fromEntries(live) }),
      });
      if (!admitted) {
        const latest = await authority.lookupConsent(request.identity, request.resource, options);
        if (latest.state !== 'found') return denial('consent_missing');
        if (latest.consent.revokedAtMs != null) return denial('consent_revoked');
        if (now() >= latest.consent.absoluteExpiresAtMs) return denial('consent_expired');
        if (latest.consent.id === consent.id) await markDisagreements(latest.consent);
        return denial('binding_mismatch');
      }
      // First use: remember what the tool looked like. Another replica may have got there first.
      const unpinned = whole
        ? []
        : live.filter(([tool]) => !consent.definitions?.some((pin) => pin.tool === tool));
      const stored = await Promise.all(
        unpinned.map(([tool, digest]) =>
          deps.storage.pinRunGrantTool({
            ...grant,
            consentId: consent.id,
            tool,
            digest,
          }),
        ),
      );
      if (stored.includes(false)) {
        const latest = await authority.lookupConsent(request.identity, request.resource, options);
        const current =
          latest.state === 'found' && latest.consent.id === consent.id ? latest.consent : undefined;
        if (!current || unpinned.some(([tool, digest]) => !pinned(current, tool, digest))) {
          // Two first uses saw two definitions. The one that lost leaves the same mark a later
          // mismatch would, so the tool is refused and the owner is told, whichever won.
          if (current) await markDisagreements(current);
          return denial('binding_mismatch');
        }
      }
      if (options.signal?.aborted) return { state: 'cancelled' };
      if (now() >= consent.absoluteExpiresAtMs) return denial('consent_expired');
      return authorized(
        consent,
        consent.absoluteExpiresAtMs,
        live.some(([tool]) => consent.askTools?.includes(tool)),
      );
    },
  };
  return {
    view,
    draft,
    grant,
    renew,
    extend,
    confirm,
    refresh,
    revoke,
    requiresGrant: requiresGrantFor,
    authority,
  };
}
