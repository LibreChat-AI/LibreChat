import { nanoid } from 'nanoid';
import { Types } from 'mongoose';
import { logger } from '@librechat/data-schemas';
import {
  ErrorTypes,
  ResourceType,
  PrincipalType,
  AccessRoleIds,
  isActionTool,
  actionDelimiter,
  openapiToFunction,
  ListingErrorCodes,
  getMarketplaceConfig,
  validateAndParseOpenAPISpec,
} from 'librechat-data-provider';
import type { AgentMCPGrant } from '@librechat/data-schemas';
import type { AgentContentCheckInput, GetAgentContentFiles } from '~/agents/content';
import type { MarketplaceInstaller, InstallContext, InstallOutcome } from './types';
import type { AgentPayload, AgentActionPayload } from '../kinds/agent';
import type { ActionOAuthTokenDeleteQuery } from '~/actions/update';
import type { AgentToolFilterDeps } from '~/agents/attachable';
import type { CreateAgentResult } from '~/agents/creates';
import type { PublishDeps } from '../publish';
import type { ServerRequest } from '~/types';
import type { ListingMCP } from '../mcp';
import { buildActionOAuthTokenDeleteQueries, deleteActionAndCredentials } from '~/actions/update';
import { checkActions, actionPolicyOf, mcpServerOf } from '../kinds/agent';
import { InstallPendingError, assertHeld, grantOwnership } from './types';
import { getSpecServerTarget } from '~/actions/credentials';
import { checkActionContent } from '~/agents/actionContent';
import { filterAttachableTools } from '~/agents/attachable';
import { createConcurrencyLimiter } from '~/utils/promise';
import { MAX_SKILL_STATES } from '~/skills/skillStates';
import { retainAgentMCPGrants } from '~/agents/grants';
import { getSafeErrorMetadata } from '~/utils/errors';
import { checkAgentContent } from '~/agents/content';
import { hiddenSavedTools } from '~/tools/filter';

/** The stored copy fields the installer reads. */
interface StoredCopy {
  id: string;
  tools?: string[];
  actions?: string[];
  skills?: string[];
  mcpServerNames?: string[];
  mcpServerGrants?: AgentMCPGrant[];
}

/** The non-secret auth fields an action carries; credentials live beside it, not inside. */
/** Stored auth fields are loose strings; they are compared with the payload's as written. */
type StoredAuth = { [K in keyof AgentActionPayload['auth']]?: string | null };

const AUTH_FIELDS = [
  'type',
  'authorization_type',
  'authorization_url',
  'client_url',
  'scope',
  'custom_auth_header',
  'token_exchange_method',
] as const;

const sameAuth = (stored: StoredAuth = {}, incoming: StoredAuth): boolean =>
  AUTH_FIELDS.every((field) => (stored[field] || undefined) === (incoming[field] || undefined));

/** The OAuth endpoints a user's client credentials and tokens are bound to. */
const OAUTH_ENDPOINTS = ['authorization_url', 'client_url'] as const;

/** The stored action fields `rebound` compares; `StoredAction['metadata']` satisfies it. */
interface StoredTarget {
  raw_spec?: string;
  auth?: StoredAuth;
}

/**
 * Whether the incoming action sends credentials somewhere else than the stored one: other OAuth
 * endpoints, or another server in the spec (host, port or path), as an ordinary action edit reads it.
 */
const rebound = (stored: StoredTarget = {}, incoming: AgentActionPayload): boolean =>
  OAUTH_ENDPOINTS.some(
    (field) => (stored.auth?.[field] || undefined) !== (incoming.auth[field] || undefined),
  ) || getSpecServerTarget(stored.raw_spec) !== getSpecServerTarget(incoming.raw_spec);

/** Tokens granted for another OAuth scope no longer match what the action asks for. */
const rescoped = (stored: StoredTarget = {}, incoming: AgentActionPayload): boolean =>
  (stored.auth?.scope || undefined) !== (incoming.auth.scope || undefined);

/** A stored action of the copy; the credential fields are read only for their presence. */
/** Deletes an action with the OAuth tokens it holds. */
const dropAction = (deps: AgentInstallDeps, actionId: string, agentId: string) =>
  deleteActionAndCredentials(actionId, agentId, {
    deleteAction: deps.deleteAction,
    deleteTokens: deps.deleteTokens,
    getActions: async (query, sensitive) =>
      (await deps.getActions(query, sensitive)).flatMap(({ action_id }) =>
        action_id ? [{ action_id }] : [],
      ),
  });

interface StoredAction {
  action_id?: string;
  metadata?: {
    domain?: string;
    raw_spec?: string;
    auth?: StoredAuth;
    api_key?: string;
    oauth_client_id?: string;
    oauth_client_secret?: string;
  };
}

export interface AgentInstallDeps {
  /** The shared creation service bound to the install's request: it validates the input, runs the tool authorization, recomputes `mcpServerNames` and grants the owner. */
  createAgent: (
    req: ServerRequest,
    input: Record<string, unknown>,
    fixed: Record<string, unknown>,
  ) => Promise<CreateAgentResult>;
  /** The create service's tool authorization collaborators for this request. */
  toolFilterDeps: (req: ServerRequest) => AgentToolFilterDeps;
  /** Tenant-scoped file lookup for the content check. */
  getFiles: GetAgentContentFiles;
  getAgent: (
    filter: { _id: string },
    projection?: Record<string, 0 | 1>,
    /** `primary` for a lookup that decides whether a copy is created, rebuilt or removed. */
    options?: { primary?: boolean },
  ) => Promise<StoredCopy | null>;
  getExistingAgentIds: (ids: string[]) => Promise<string[]>;
  /** The copy's stored actions; secrets are only asked for to learn whether the user set them. */
  getActions: (query: { agentId: string }, includeSensitive?: boolean) => Promise<StoredAction[]>;
  updateAgent: (
    filter: { id: string },
    data: Record<string, unknown>,
    options: { updatingUserId: string; forceVersion?: boolean; preserveMCPAccess?: boolean },
  ) => Promise<unknown>;
  deleteAgent: (filter: { id: string }) => Promise<unknown>;
  updateAction: (
    query: { actionId: string; agentId: string },
    data: Record<string, unknown>,
  ) => Promise<unknown>;
  deleteAction: (query: { actionId: string; agentId: string }) => Promise<unknown>;
  /** Drops the cached OAuth tokens of an action, whoever holds them. */
  deleteTokens: (query: ActionOAuthTokenDeleteQuery) => Promise<unknown>;
  /** A user's stored OAuth token for an action, by `<userId>:<actionId>` identifier. */
  findToken: (query: { userId: string; type: string; identifier: string }) => Promise<unknown>;
  deleteActions: (query: { agentId: string }) => Promise<unknown>;
  /** Encodes an action domain the way agent tool names and action references carry it. */
  domainParser: (domain: string) => Promise<string | undefined>;
  listingMCP: Pick<ListingMCP, 'serverFor' | 'needsAuth'>;
  findMCPServerByServerName: (
    serverName: string,
  ) => Promise<{ listingId?: { toString(): string } } | null>;
  grantPermission: PublishDeps['grantPermission'];
  /** The user's explicit active state for a skill, as the skill installer writes it. */
  setSkillState: (
    userId: string,
    skillId: string,
    active: boolean,
    limit: number,
    keep?: (skillId: string) => boolean,
    agentId?: string,
  ) => Promise<boolean>;
  invalidateUserDoc: (userId: string) => Promise<void>;
  /**
   * Releases the skills the agent copies keep switched on: a skill no copy and none of the user's
   * own agents needs goes back off. Answers whether a skill state changed.
   */
  releaseSkillActivations: (
    userId: string,
    agentIds: string[],
    /** Skills the copy keeps; everything else it holds is released. */
    except?: string[],
  ) => Promise<boolean>;
  /** The deployment skill ids, which have no Skill document. */
  getDeploymentSkillIds: () => Array<{ toString(): string }>;
}

/** A version action and the copy's stored action it updates. */
interface Matched {
  action: AgentActionPayload;
  stored: StoredAction;
}

/** What the version's dependencies came to for this user. */
interface Resolved {
  /** Author's server name to the materialized server's name, for those that are available. */
  servers: Map<string, string>;
  skills: string[];
  /** The skills this install created, the only ones it switches on. */
  fresh: string[];
  needsAuth: boolean;
  failure?: Extract<InstallOutcome, { ok: false }>;
}

const notAction = (tool: string) => !isActionTool(tool);

const OPTIONAL_FIELDS = [
  'description',
  'instructions',
  'model_parameters',
  'artifacts',
  'recursion_limit',
  'hide_sequential_outputs',
  'end_after_tools',
  'allow_parameter_overrides',
  'allow_caller_instructions',
  'visuals',
  'custom_visuals',
  'memory_access',
] as const;

/** Holds the actions' metadata and generated functions to the filters the action routes apply. */
const actionsBlocked = (req: ServerRequest, actions: AgentActionPayload[]): boolean =>
  !checkActionContent(
    actions.map(({ domain, raw_spec, auth }) => ({ metadata: { domain, raw_spec, auth } })),
    req.config?.filters,
  ).ok;

const contentCode = (code: string) =>
  code === ErrorTypes.CONTENT_FILTER_BLOCK
    ? ListingErrorCodes.CONTENT_BLOCKED
    : ListingErrorCodes.INVALID;

/** Writes the agent fields the version carries; everything else on the copy is the user's. */
function fieldsOf(payload: AgentPayload, resolved: Resolved): Record<string, unknown> {
  const tools: string[] = [];
  for (const tool of payload.tools) {
    const name = mcpServerOf(tool);
    if (name == null || !payload.mcpServers.some((entry) => entry.name === name)) {
      tools.push(tool);
      continue;
    }
    const actual = resolved.servers.get(name);
    if (actual) {
      tools.push(`${tool.slice(0, tool.length - name.length)}${actual}`);
    }
  }
  const optional = {
    description: payload.description,
    instructions: payload.instructions,
    model_parameters: payload.model_parameters,
    conversation_starters: payload.conversation_starters,
    category: payload.category,
    artifacts: payload.artifacts,
    recursion_limit: payload.recursion_limit,
    hide_sequential_outputs: payload.hide_sequential_outputs,
    end_after_tools: payload.end_after_tools,
    allow_parameter_overrides: payload.allow_parameter_overrides,
    allow_caller_instructions: payload.allow_caller_instructions,
    visuals: payload.visuals,
    custom_visuals: payload.custom_visuals,
    memory_access: payload.memory_access,
  };
  return {
    name: payload.name,
    provider: payload.provider,
    model: payload.model,
    tools,
    ...Object.fromEntries(Object.entries(optional).filter(([, value]) => value !== undefined)),
    ...(resolved.skills.length > 0 && {
      skills: resolved.skills,
      skills_enabled: true,
      skills_scope: 'selected',
    }),
  };
}

/**
 * An agent install is a new agent the installer owns, made through the shared creation service
 * so tool authorization runs and `mcpServerNames` is recomputed. Dependencies install first,
 * each as its own install; the copy's tool keys name the materialized server and its skills are
 * the installer's own copies, and a dependency that is unavailable leaves what needs it off.
 * Actions are recreated from the spec, domain and auth type with no credentials, so an install
 * with an authenticated action, or a dependency waiting on the user's key, lands `needs_auth`.
 */
export function createAgentInstaller(deps: AgentInstallDeps): MarketplaceInstaller {
  /** Deployment skills have no Skill document, so their overrides are never orphans. */
  /** Whether the user holds an OAuth token, or a refresh token, for one of the copy's actions. */
  const signedIn = async (userId: string, actionId: string): Promise<boolean> => {
    const identifier = `${userId}:${actionId}`;
    const [token, refresh] = await Promise.all([
      deps.findToken({ userId, type: 'oauth', identifier }),
      deps.findToken({ userId, type: 'oauth_refresh', identifier: `${identifier}:refresh` }),
    ]);
    return token != null || refresh != null;
  };
  const isDeployment = (id: string): boolean =>
    deps.getDeploymentSkillIds().some((deployed) => deployed.toString() === id);
  /**
   * Lets go of every activation the copy holds outside `kept`. Derived from what it owns, not from
   * what changed this time, so one that failed before is released by the next update.
   */
  async function releaseOutside(context: InstallContext, kept: string[]): Promise<void> {
    assertHeld(context);
    let changed: boolean | undefined;
    try {
      changed = await deps.releaseSkillActivations(context.user.id, [context.targetId], kept);
    } finally {
      /** A release that stopped part way may have switched some skills off. */
      if (changed !== false) {
        await deps.invalidateUserDoc(context.user.id);
      }
    }
  }

  /** Applies a version to an existing copy; `binds` learns the skills the copy binds once it is written. */
  async function updateCopy(
    context: InstallContext,
    copy: StoredCopy,
    binds: (skills: string[]) => void,
  ): Promise<InstallOutcome> {
    const { req, version } = context;
    const payload = version.payload as AgentPayload;
    /**
     * An action document written before its reference reached the agent (a run that died between
     * the two) is no action of the copy's: drop it so the version's action is added again.
     */
    const referenced = new Set((copy.actions ?? []).map((ref) => ref.split(actionDelimiter).pop()));
    const stored = await deps.getActions({ agentId: copy.id }, true);
    const kept: StoredAction[] = [];
    for (const action of stored) {
      if (action.action_id && !referenced.has(action.action_id)) {
        assertHeld(context);
        await dropAction(deps, action.action_id, copy.id);
      } else {
        kept.push(action);
      }
    }
    /**
     * An action is the copy's own by its domain: one whose spec changed is updated in place, so
     * the user's credentials stay and no second action appears beside it. Only an action with
     * no counterpart is added, and one the version dropped is removed.
     */
    const open = [...kept];
    const added: AgentActionPayload[] = [];
    const matched: Matched[] = [];
    let waiting = false;
    const claim = (action: AgentActionPayload, at: number) => {
      const [match] = open.splice(at, 1);
      matched.push({ action, stored: match });
      /** A credential the user has not supplied still blocks the copy, however the action got here. */
      waiting ||=
        action.auth.type !== 'none' &&
        (rebound(match.metadata, action) ||
          rescoped(match.metadata, action) ||
          !hasCredentials(match, action.auth.type));
    };
    /** Unchanged actions are claimed first, so they never make a changed sibling look ambiguous. */
    const rest: AgentActionPayload[] = [];
    for (const action of payload.actions) {
      const at = open.findIndex(
        ({ metadata }) =>
          metadata?.domain === action.domain && metadata?.raw_spec === action.raw_spec,
      );
      if (at < 0) {
        rest.push(action);
      } else {
        claim(action, at);
      }
    }
    /** Without an exact spec, a lone unclaimed action on the domain is the counterpart; several are ambiguous. */
    for (const action of rest) {
      const hosts = open.filter(({ metadata }) => metadata?.domain === action.domain);
      if (hosts.length === 1) {
        claim(action, open.indexOf(hosts[0]));
      } else {
        added.push(action);
      }
    }
    /** An unchanged OAuth action still waits for the user's sign-in when no token is stored. */
    for (const { action, stored } of matched) {
      if (waiting) {
        break;
      }
      if (action.auth.type === 'oauth' && stored.action_id) {
        waiting = !(await signedIn(context.user.id, stored.action_id));
      }
    }
    /** Held to the policy again: a new spec, changed auth, or an operation the copy does not yet enable. */
    const held = new Set(copy.tools ?? []);
    const incoming = [...added];
    for (const { action, stored } of matched) {
      const changed =
        stored.metadata?.raw_spec !== action.raw_spec ||
        !sameAuth(stored.metadata?.auth, action.auth);
      if (changed || (await operationsOf(action)).tools.some((tool) => !held.has(tool))) {
        incoming.push(action);
      }
    }
    const refused = await checkActions(incoming, actionPolicyOf(req));
    if (refused) {
      return { ok: false, code: refused.code };
    }
    if (actionsBlocked(req, incoming)) {
      return { ok: false, code: ListingErrorCodes.CONTENT_BLOCKED };
    }
    const resolved = await resolve(context);
    if (resolved.failure) {
      return resolved.failure;
    }
    /**
     * Only skills this update installed start on; a newly bound skill the user already had keeps
     * its own state. They are bound only after activation.
     */
    const bound = new Set(copy.skills ?? []);
    const bind = resolved.skills.filter((id) => !bound.has(id));
    const retained = { ...resolved, skills: resolved.skills.filter((id) => bound.has(id)) };
    const outcome = await refresh(context, copy, added, retained, false, waiting, matched, open);
    if (outcome.ok) {
      binds(retained.skills);
    }
    if (!outcome.ok || bind.length === 0) {
      return outcome;
    }
    if (!(await activate(context, { ...resolved, skills: resolved.fresh }))) {
      return { ok: false, code: ListingErrorCodes.LIMIT_REACHED };
    }
    assertHeld(context);
    await deps.updateAgent(
      { id: copy.id },
      { skills: resolved.skills, skills_enabled: true, skills_scope: 'selected' },
      { updatingUserId: context.user.id },
    );
    binds(resolved.skills);
    return outcome;
  }

  async function resolve(context: InstallContext): Promise<Resolved> {
    const payload = context.version.payload as AgentPayload;
    const resolved: Resolved = { servers: new Map(), skills: [], fresh: [], needsAuth: false };
    let busy = false;
    /**
     * Dependencies hold separate listing locks, so a few install at once; results keep payload
     * order. Every started install finishes before a failure is raised, so none keeps writing
     * after the parent lets go of its lock.
     */
    const limit = createConcurrencyLimiter(
      getMarketplaceConfig(context.req.config?.config?.marketplace).install.dependencyConcurrency,
    );
    const settled = await Promise.allSettled(
      [...payload.mcpServers, ...payload.skills].map((entry) =>
        limit(async () => ({
          entry,
          result: await context.installDependency(entry.listingId, entry.minVersion),
        })),
      ),
    );
    const failure = settled.find(
      (item): item is PromiseRejectedResult => item.status === 'rejected',
    );
    if (failure) {
      throw failure.reason;
    }
    const results = settled.flatMap((item) => (item.status === 'fulfilled' ? [item.value] : []));
    for (const { entry, result } of results) {
      if (result.state === 'forbidden') {
        resolved.failure = { ok: false, code: ListingErrorCodes.KIND_FORBIDDEN, kind: result.kind };
        return resolved;
      }
      if (result.state === 'changed') {
        resolved.failure = { ok: false, code: ListingErrorCodes.VERSION_CHANGED };
        continue;
      }
      busy ||= result.state === 'pending';
      if (result.state === 'unavailable' || result.state === 'pending') {
        continue;
      }
      if ('name' in entry) {
        const server = await deps.listingMCP.serverFor(entry.listingId);
        if (server && typeof entry.name === 'string') {
          resolved.servers.set(entry.name, server.serverName);
          resolved.needsAuth ||= result.state === 'needs_auth';
        }
      } else if (typeof result.targetId === 'string') {
        resolved.skills.push(result.targetId);
        if (result.fresh) {
          resolved.fresh.push(result.targetId);
        }
      }
    }
    /** A dependency another request is still installing is not absent: the copy waits for it. */
    if (busy) {
      /** Fresh skills stay off while waiting: the retry finds them fresh again (their install rows
       *  name this parent) and switches them on once the agent copy exists. */
      throw new InstallPendingError('dependency install in progress');
    }
    return resolved;
  }

  /**
   * A dependency skill installs inactive; the agent that bundles it needs it on for its owner.
   * Run only once the agent copy exists, so a refused or failed install switches nothing on.
   */
  async function activate(context: InstallContext, resolved: Resolved): Promise<boolean> {
    try {
      for (const skillId of resolved.skills) {
        assertHeld(context);
        const on = await deps.setSkillState(
          context.user.id,
          skillId,
          true,
          MAX_SKILL_STATES,
          isDeployment,
          context.targetId,
        );
        if (!on) {
          return false;
        }
      }
      return true;
    } finally {
      /** After any attempt: written overrides, or orphans pruned at the limit, must not wait for the cache. */
      if (resolved.skills.length > 0) {
        await deps.invalidateUserDoc(context.user.id);
      }
    }
  }

  /** Validates an action's spec and domain, and names the tool keys its enabled operations make. */
  async function operationsOf(
    action: AgentActionPayload,
  ): Promise<{ encoded: string; tools: string[] }> {
    const parsed = validateAndParseOpenAPISpec(action.raw_spec);
    const encoded = await deps.domainParser(action.domain);
    if (!parsed.status || !parsed.spec || !encoded) {
      throw Object.assign(new Error('action spec unavailable'), {
        code: ListingErrorCodes.INVALID,
      });
    }
    const selected = action.operations && new Set(action.operations);
    const tools: string[] = [];
    for (const { name } of openapiToFunction(parsed.spec as Parameters<typeof openapiToFunction>[0])
      .functionSignatures) {
      if (!selected || selected.has(name)) {
        tools.push(`${name}${actionDelimiter}${encoded}`);
      }
    }
    return { encoded, tools };
  }

  /** Adds actions to the copy from their spec, domain and auth type, with no credentials. */
  async function addActions(
    context: InstallContext,
    copy: StoredCopy,
    actions: AgentActionPayload[],
    userId: string,
  ): Promise<void> {
    if (actions.length === 0) {
      return;
    }
    const refs: string[] = [];
    const tools: string[] = [];
    for (const action of actions) {
      const operations = await operationsOf(action);
      const actionId = nanoid();
      assertHeld(context);
      await deps.updateAction(
        { actionId, agentId: copy.id },
        {
          action_id: actionId,
          agent_id: copy.id,
          user: userId,
          metadata: { domain: action.domain, raw_spec: action.raw_spec, auth: action.auth },
        },
      );
      refs.push(`${operations.encoded}${actionDelimiter}${actionId}`);
      tools.push(...operations.tools);
    }
    assertHeld(context);
    await deps.updateAgent(
      { id: copy.id },
      { tools: [...(copy.tools ?? []), ...tools], actions: [...(copy.actions ?? []), ...refs] },
      { updatingUserId: userId, forceVersion: true, preserveMCPAccess: true },
    );
  }

  /** Recreates the version's actions on a new copy, replacing what a crashed attempt left. */
  async function writeActions(
    context: InstallContext,
    copy: StoredCopy,
    payload: AgentPayload,
    userId: string,
  ): Promise<void> {
    if (payload.actions.length === 0 || (copy.actions?.length ?? 0) > 0) {
      return;
    }
    assertHeld(context);
    await deps.deleteActions({ agentId: copy.id });
    await addActions(context, { ...copy, actions: [] }, payload.actions, userId);
  }

  /**
   * Writes the context's version onto an existing copy: fields, tools held to the create path's
   * authorization, the skills the version still has, and `added` actions on top of `copy`'s.
   */
  async function refresh(
    context: InstallContext,
    copy: StoredCopy,
    added: AgentActionPayload[],
    resolved: Resolved,
    resetActions: boolean,
    /** Whether an action the copy already holds still waits on the user's credentials. */
    pendingAuth = false,
    /** The version's actions the copy already holds, reconciled here after every check passes. */
    matched: Matched[] = [],
    /** The copy's actions the version no longer has: removed with their tool keys. */
    dropped: StoredAction[] = [],
  ): Promise<InstallOutcome> {
    const { req, user, version } = context;
    const payload = version.payload as AgentPayload;
    const fields = fieldsOf(payload, resolved);
    const content = await checkAgentContent({
      filters: req.config?.filters,
      user: req.user as AgentContentCheckInput['user'],
      agentData: fields as AgentContentCheckInput['agentData'],
      getFiles: deps.getFiles,
    });
    if (!content.ok) {
      return { ok: false, code: contentCode(content.error.code) };
    }
    const names = new Set<string>();
    const grants = new Map<string, AgentMCPGrant>();
    const attachable = await filterAttachableTools(
      fields.tools as string[],
      deps.toolFilterDeps(req),
      names,
      grants,
      hiddenSavedTools(copy.tools, req.config),
    );
    /** Every spec is validated and every tool key named before the first write. */
    const suffixes: string[] = [];
    const fresh: string[] = [];
    for (const { action } of matched) {
      const operations = await operationsOf(action);
      suffixes.push(`${actionDelimiter}${operations.encoded}`);
      fresh.push(...operations.tools);
    }
    for (const action of added) {
      await operationsOf(action);
    }
    const goneIds = new Set(dropped.map(({ action_id }) => action_id));
    const gone = (copy.actions ?? []).filter((ref) =>
      goneIds.has(ref.split(actionDelimiter).pop()),
    );
    const remaining = (copy.actions ?? []).filter((ref) => !gone.includes(ref));
    const goneSuffixes = gone.map(
      (ref) => `${actionDelimiter}${ref.slice(0, ref.lastIndexOf(actionDelimiter))}`,
    );
    /** Only updates that reach the first write should be resumed by the repair sweep. */
    await context.begin?.();
    for (const { action, stored } of matched) {
      if (
        stored.metadata?.raw_spec !== action.raw_spec ||
        !sameAuth(stored.metadata?.auth, action.auth)
      ) {
        const reset = rebound(stored.metadata, action);
        const actionId = stored.action_id as string;
        /** A new scope keeps the client credentials but not the tokens granted under the old one. */
        if (reset || rescoped(stored.metadata, action)) {
          /** Tokens first and idempotent: a retry after a crash still sees the old endpoints and repeats it. */
          assertHeld(context);
          await Promise.all(
            buildActionOAuthTokenDeleteQueries(actionId).map((query) => deps.deleteTokens(query)),
          );
        }
        assertHeld(context);
        await deps.updateAction(
          { actionId, agentId: copy.id },
          {
            'metadata.raw_spec': action.raw_spec,
            'metadata.auth': action.auth,
            /** The user's credentials are not carried to other endpoints or servers: they enter them again. */
            ...(reset && {
              $unset: {
                'metadata.api_key': '',
                'metadata.oauth_client_id': '',
                'metadata.oauth_client_secret': '',
              },
            }),
          },
        );
      }
    }
    /**
     * The matched actions' tools are rebuilt from the version's selections: every key under their
     * domain is dropped first, so an operation the spec lost goes even when an earlier attempt
     * already stored the new spec.
     */
    const tools = [
      ...attachable,
      ...new Set([
        ...(copy.tools ?? []).filter(
          (tool) =>
            isActionTool(tool) &&
            ![...suffixes, ...goneSuffixes].some((suffix) => tool.endsWith(suffix)),
        ),
        ...fresh,
      ]),
    ];
    /** A field the new version leaves out is cleared, not kept from the old one. */
    const absent = OPTIONAL_FIELDS.filter((field) => payload[field] === undefined);
    /** Empty and enabled would mean the whole catalog, so a dropped skill dependency turns skills off. */
    const unbound = resolved.skills.length === 0 && (copy.skills?.length ?? 0) > 0;
    assertHeld(context);
    await deps.updateAgent(
      { id: copy.id },
      {
        ...fields,
        conversation_starters: payload.conversation_starters ?? [],
        category: payload.category ?? 'general',
        tools,
        mcpServerNames: [...names],
        mcpServerGrants: retainAgentMCPGrants(names, grants, copy.mcpServerGrants ?? []),
        ...(unbound && { skills: [], skills_enabled: false }),
        ...(gone.length > 0 && { actions: remaining }),
        ...(resetActions && { actions: [] }),
        ...(absent.length > 0 && { $unset: Object.fromEntries(absent.map((f) => [f, ''])) }),
      },
      { updatingUserId: user.id, forceVersion: true },
    );
    await addActions(context, { ...copy, tools, actions: remaining }, added, user.id);
    /** After the agent stops referencing them, so a run that dies here leaves documents the next update clears. */
    for (const { action_id } of dropped) {
      if (action_id) {
        assertHeld(context);
        await dropAction(deps, action_id, copy.id);
      }
    }
    return {
      ok: true,
      needsAuth:
        resolved.needsAuth || pendingAuth || added.some((action) => action.auth.type !== 'none'),
    };
  }

  /** Whether the user has supplied what the stored action authenticates with. */
  const hasCredentials = ({ metadata }: StoredAction, type: string): boolean =>
    type === 'oauth'
      ? Boolean(metadata?.oauth_client_id && metadata.oauth_client_secret)
      : Boolean(metadata?.api_key);

  const needsCredentials = (payload: AgentPayload) =>
    payload.actions.some((action) => action.auth.type !== 'none');

  return {
    kind: 'agent',
    resourceType: ResourceType.AGENT,
    /** An update repeats idempotently, so one that stopped part way is resumed by the repair sweep. */
    resumable: true,
    async exists({ targetId }) {
      /** Decides whether a copy is rebuilt or removed: a lagging secondary must not hide a fresh one. */
      return (await deps.getAgent({ _id: targetId }, { versions: 0 }, { primary: true })) != null;
    },
    async existing(targetIds) {
      return new Set(await deps.getExistingAgentIds(targetIds));
    },
    async create(context): Promise<InstallOutcome> {
      const { req, user, targetId, listingId, version } = context;
      const payload = version.payload as AgentPayload;
      /** The policy may have tightened since the version was approved. */
      const refused = await checkActions(payload.actions, actionPolicyOf(req));
      if (refused) {
        return { ok: false, code: refused.code };
      }
      if (actionsBlocked(req, payload.actions)) {
        return { ok: false, code: ListingErrorCodes.CONTENT_BLOCKED };
      }
      const resolved = await resolve(context);
      if (resolved.failure) {
        return resolved.failure;
      }
      /** Decides whether the copy is created: a lagging secondary must not hide one already made. */
      const existing = await deps.getAgent({ _id: targetId }, { versions: 0 }, { primary: true });
      let copy = existing;
      if (!copy) {
        assertHeld(context);
        const created = await deps.createAgent(req, fieldsOf(payload, resolved), {
          _id: targetId,
          marketplace: { listingId: new Types.ObjectId(listingId), disabled: false },
        });
        if (!created.ok) {
          return { ok: false, code: contentCode(created.error.code) };
        }
        copy = created.value;
      }
      // Wait for both writes before releasing the lease, even if one fails.
      await grantOwnership(context, async () => {
        const results = await Promise.allSettled(
          [
            [ResourceType.AGENT, AccessRoleIds.AGENT_OWNER],
            [ResourceType.REMOTE_AGENT, AccessRoleIds.REMOTE_AGENT_OWNER],
          ].map(([resourceType, accessRoleId]) =>
            deps.grantPermission({
              principalType: PrincipalType.USER,
              principalId: user.id,
              resourceType,
              resourceId: targetId,
              accessRoleId,
              grantedBy: user.id,
            }),
          ),
        );
        const failed = results.find((result) => result.status === 'rejected');
        if (failed) {
          throw failed.reason;
        }
      });
      if (existing) {
        /** A copy an earlier attempt left may hold another version, and its actions are not yet the user's. */
        assertHeld(context);
        await deps.deleteActions({ agentId: existing.id });
        const bare = { ...existing, actions: [], tools: (existing.tools ?? []).filter(notAction) };
        const outcome = await refresh(context, bare, payload.actions, resolved, true);
        if (!outcome.ok) {
          return outcome;
        }
        if (!(await activate(context, { ...resolved, skills: resolved.fresh }))) {
          return { ok: false, code: ListingErrorCodes.LIMIT_REACHED };
        }
        /** An earlier attempt may have claimed skills a newer version dropped; they go now. */
        await releaseOutside(context, resolved.skills);
        return outcome;
      }
      await writeActions(context, copy, payload, user.id);
      if (!(await activate(context, { ...resolved, skills: resolved.fresh }))) {
        return { ok: false, code: ListingErrorCodes.LIMIT_REACHED };
      }
      await releaseOutside(context, resolved.skills);
      return { ok: true, needsAuth: resolved.needsAuth || needsCredentials(payload) };
    },
    /**
     * Applies the version's fields and tools, with the tools held to the create path's
     * authorization for this user, and adds the actions the version has that the copy lacks
     * (by domain). An action the copy holds keeps its credentials; its spec, auth type and tool
     * keys are reconciled with the version on every update, so an interrupted one is repaired.
     */
    async update(context) {
      const copy = await deps.getAgent(
        { _id: context.targetId },
        { versions: 0 },
        { primary: true },
      );
      if (!copy) {
        return { ok: false, code: ListingErrorCodes.NOT_FOUND };
      }
      /**
       * Whatever the update comes to (applied, refused, waiting on a dependency, failed), the
       * copy keeps activations only for the skills it binds afterwards: claims made for skills it
       * did not end up binding go, and so do those of skills it dropped.
       */
      let bound = copy.skills ?? [];
      const settle = async () => {
        if (context.held?.() !== false) {
          await releaseOutside(context, bound);
        }
      };
      let outcome: Awaited<ReturnType<typeof updateCopy>>;
      try {
        outcome = await updateCopy(context, copy, (skills) => {
          bound = skills;
        });
      } catch (error) {
        /**
         * A failure part way may have written the copy's skills already: what it binds is read
         * back rather than assumed. The update's own failure is what the caller sees; a release
         * that fails here is retried by the next update.
         */
        await (async () => {
          const stored = await deps.getAgent(
            { _id: context.targetId },
            { versions: 0 },
            { primary: true },
          );
          bound = stored?.skills ?? [];
          await settle();
        })().catch((release) =>
          logger.warn(
            '[marketplace] skill release after a failed update',
            getSafeErrorMetadata(release),
          ),
        );
        throw error;
      }
      await settle();
      return outcome;
    },
    async auth({ targetId, userId }) {
      const copy = await deps.getAgent({ _id: targetId }, { versions: 0 }, { primary: true });
      if (!copy) {
        return { pending: false };
      }
      const stored = await deps.getActions({ agentId: copy.id }, true);
      const missing = stored.some(
        (action) =>
          action.metadata?.auth?.type != null &&
          action.metadata.auth.type !== 'none' &&
          !hasCredentials(action, action.metadata.auth.type),
      );

      /** An OAuth action needs the user's sign-in until a token (or its refresh token) is stored; checked at once. */
      const signins = await Promise.all(
        stored.flatMap((action) =>
          action.metadata?.auth?.type === 'oauth' && action.action_id
            ? [signedIn(userId, action.action_id)]
            : [],
        ),
      );

      /**
       * Marketplace servers answer for this user; a server the deployment configures has no
       * per-user answer here, so the recorded state stands unless something else is known.
       * The servers are independent, so they are asked at once.
       */
      const names = copy.mcpServerNames ?? [];
      const answers = await Promise.all(
        names.map(async (name) => {
          const server = await deps.findMCPServerByServerName(name);
          if (!server?.listingId) {
            return undefined;
          }
          return deps.listingMCP.needsAuth(server.listingId.toString(), userId);
        }),
      );
      const servers = names.filter((_, index) => answers[index] === true);
      const pending = missing || signins.includes(false) || servers.length > 0;
      return {
        pending: pending || !answers.includes(undefined) ? pending : undefined,
        agentSetup: { agentId: copy.id, servers },
      };
    },
    async remove({ targetId }) {
      /** Decides whether a copy is deleted: a lagging secondary must not hide one just made. */
      const copy = await deps.getAgent({ _id: targetId }, { versions: 0 }, { primary: true });
      if (copy) {
        /** deleteAgent clears the actions' OAuth tokens, which it finds through the action documents. */
        await deps.deleteAgent({ id: copy.id });
      }
    },
    /**
     * A copy holds the skills it switched on for as long as it exists, so a kept copy releases
     * nothing. Deleting the copy releases them as well; this covers a copy about to be removed,
     * before it goes (a failure leaves it for the retry), and one that was never made.
     */
    async release({ targetId, userId }, removed) {
      if (!removed) {
        return;
      }
      let changed: boolean | undefined;
      try {
        changed = await deps.releaseSkillActivations(userId, [targetId]);
      } finally {
        /** A release that stopped part way may have switched some skills off. */
        if (changed !== false) {
          await deps.invalidateUserDoc(userId);
        }
      }
    },
  };
}
