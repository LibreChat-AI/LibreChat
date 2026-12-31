import {
  Permissions,
  PermissionTypes,
  resolveMCPAppOperationLimits,
} from 'librechat-data-provider';
import type {
  TLiveCode,
  TLiveCall,
  TLiveOffer,
  TLiveParam,
  TLiveAnswer,
  TLiveResult,
  TLiveConsent,
  TLiveRequest,
  TLiveQuestion,
  TLiveWithdrawal,
  TArtifactLive,
} from 'librechat-data-provider';
import type {
  AllMethods,
  ArtifactLive,
  LeanArtifact,
  ArtifactConsent,
  LeanArtifactVersion,
} from '@librechat/data-schemas';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type {
  LiveServer,
  LiveSession,
  LiveSettings,
  LiveServerState,
  OpenLiveServers,
} from './servers';
import type { ArtifactCaller, ArtifactFailed, ArtifactOutcome } from '../service';
import type { ApproveTool, ToolOrigin, ToolRequest } from './approve';
import type { OboTokenResolutionReason } from '~/mcp/oauth/obo';
import type { MCPAgentTools } from '~/mcp/apps/scope';
import type { AdminAuditEvent } from '~/admin/audit';
import type { CheckArtifactAccess } from '../access';
import type { ServerOwner, ToolKind } from './rules';
import type { MCPDirectTool } from '~/mcp/apps';
import type { CountCall, Need } from './limits';
import type { Refusal } from './explain';
import { explainConflict, findConflict, isAllowed, kindOf } from './rules';
import { digestCall, digestPage, digestSeen, stampOf } from './consent';
import { explainCall, explainUnknown, refuseCalls } from './explain';
import { OAuthPromptUnattendedError } from '~/mcp/oauth/unattended';
import { OboTokenResolutionError } from '~/mcp/oauth/obo';
import { OpenIDReauthRequiredError } from '~/utils/oidc';
import { isAuthorizationRequired } from '~/mcp/errors';
import { getSafeErrorMetadata } from '~/utils/errors';
import { isShortNameTaken } from '~/mcp/apps/scope';
import { checkAccess } from '~/middleware/access';
import { findOwnTools, namesOf } from './own';
import { buildArguments } from './arguments';
import { liveSettingsOf } from './servers';
import { readCalls } from './declare';
import { Places } from './limits';

const KB = 1024;
const DAY_MS = 86_400_000;
/** Only the latest are kept, so that the row cannot grow without end. */
const MAX_ANSWERS = 20;
const KINDS: readonly ToolKind[] = ['reads', 'silent'];
/** The sign-in was fine, and the identity provider has made no token from it. */
const REFUSED_EXCHANGE = new Set<OboTokenResolutionReason>([
  'exchange_failed',
  'empty_exchange_response',
  'setup_required',
]);

type Failed = Extract<TLiveAnswer, { ok: false }>;

/** A version whose page may make calls, for a person who may see it. */
interface OpenLive {
  artifact: LeanArtifact;
  version: LeanArtifactVersion;
  calls: Map<string, TLiveCall>;
  publisher: string;
  /** Digest of all calls and the publisher, which is what the person answers. */
  page: string;
  consent: ArtifactConsent | null;
  settings: LiveSettings;
  /** For the rules about tools. */
  origin: ToolOrigin;
}

/** A question, and what is kept when it is answered. */
interface Asked {
  question: TLiveQuestion;
  offered: { name: string; call: string; seen: string }[];
  stampFor: (revision: string | null) => string;
}

/** When the work for a request ends: because the client has left, or because time is up. */
interface Ending {
  signal: AbortSignal;
  timeout: AbortSignal;
}

/** Calls before they are stored. */
export interface Declared {
  live: TArtifactLive;
  /** The calls that the version already has. One that stays as it is needs nothing. */
  kept?: TArtifactLive;
  /** Left out for a person who declares by hand. */
  agent?: MCPAgentTools;
  /** Left out for a new artifact. */
  artifactId?: string;
  /** The agent that declares them, and its chat. */
  origin?: ToolOrigin;
}

/** The chat is a private one, so it is left out for anybody but the person who made the version. */
function getOrigin({ origin, createdBy }: LeanArtifactVersion, userId: string): ToolOrigin {
  const absent = origin?.by === 'person' ? null : undefined;
  const { agentId = absent, conversationId = absent } = origin ?? {};
  const isHidden = conversationId !== null && createdBy.user.toString() !== userId;
  return { agentId, conversationId: isHidden ? undefined : conversationId };
}

type FindServer = (call: TLiveCall) => { ok: true; server: LiveServer } | Failed;

/** Writes to the audit log what a person has allowed or taken back. */
export type LiveAudit = (event: AdminAuditEvent) => Promise<void>;

export interface LiveService {
  /** What this person has to be asked before the page of this version may call anything. */
  ask: (
    session: LiveSession,
    id: string,
    number: number,
    signal: AbortSignal,
  ) => Promise<ArtifactOutcome<TLiveQuestion>>;
  /** Keeps their answer to exactly the question that `ask` gave. */
  answer: (
    session: LiveSession,
    id: string,
    number: number,
    consent: TLiveConsent,
    output: { audit: LiveAudit; signal: AbortSignal },
  ) => Promise<ArtifactOutcome<TLiveQuestion>>;
  /**
   * Checks calls that somebody wants to declare, with their own access, and gives them back with
   * the names that the servers use. For an agent it must also be a tool that the agent has.
   */
  review: (
    session: LiveSession,
    declared: Declared,
    signal: AbortSignal,
  ) => Promise<ArtifactOutcome<TArtifactLive>>;
  /**
   * Whether a page may be live inside another, for this person. Frames of one tab can always send
   * each other messages, so the two are looked at as one page.
   */
  mayJoin: (session: LiveSession, outer: ArtifactLive, inner: ArtifactLive) => Promise<boolean>;
  /** Also while live artifacts are switched off, and for an artifact they may not see any more. */
  withdraw: (caller: ArtifactCaller, id: string, audit: LiveAudit) => Promise<TLiveWithdrawal>;
  /**
   * Makes the calls of a page. `begin` comes before the first answer and not at all after a
   * failure; `emit` gets each answer when it is ready.
   */
  run: (
    session: LiveSession,
    id: string,
    number: number,
    request: TLiveRequest,
    output: {
      signal: AbortSignal;
      begin: () => void;
      emit: (index: number, answer: TLiveAnswer) => void;
    },
  ) => Promise<ArtifactOutcome<null>>;
}

export interface LiveServiceDeps {
  db: Pick<
    AllMethods,
    | 'getArtifact'
    | 'getUserNames'
    | 'getRoleByName'
    | 'getArtifactVersion'
    | 'getArtifactConsent'
    | 'saveArtifactConsent'
    | 'deleteArtifactConsent'
  >;
  check: CheckArtifactAccess;
  openServers: OpenLiveServers;
  countCall: CountCall;
  approveTool: ApproveTool;
  logger: { info: (...args: unknown[]) => void; error: (...args: unknown[]) => void };
}

const refuse = (code: TLiveCode): Failed => ({ ok: false, code });
const fail = (code: ArtifactFailed['error']['code']): ArtifactFailed => ({
  ok: false,
  error: { code },
});

/** Values that a page could send, to find out whether a rule is against the tool as such. */
function sampleOf(param: TLiveParam): string | number | boolean {
  switch (param.type) {
    case 'enum':
      return param.values[0];
    case 'boolean':
      return false;
    case 'date':
    case 'integer':
      return param.min;
  }
}

const sampleArguments = ({ arguments: fixed, params }: TLiveCall): Record<string, unknown> => ({
  ...fixed,
  ...Object.fromEntries(Object.entries(params).map(([key, param]) => [key, sampleOf(param)])),
});

/** Text and structured data, and nothing that leads elsewhere, such as links, pages or images. */
function shape({ content, structuredContent }: CallToolResult): TLiveResult {
  return {
    content: content.flatMap((part) =>
      part.type === 'text' ? [{ type: part.type, text: part.text }] : [],
    ),
    ...(structuredContent && { structuredContent }),
  };
}

/** What a failure means for the person: who has to do something, or that trying again can help. */
function reasonOf(error: unknown, { isExchanged }: LiveServer): Failed {
  if (error instanceof OpenIDReauthRequiredError) {
    return refuse('sign_in');
  }
  if (error instanceof OboTokenResolutionError) {
    const isRefused = REFUSED_EXCHANGE.has(error.reason);
    if (error.retryable || isRefused) {
      return { ...refuse('failed'), ...(!error.retryable && { isFinal: true }) };
    }
    return refuse('sign_in');
  }
  if (error instanceof OAuthPromptUnattendedError) {
    return refuse('needs_connection');
  }
  if (isAuthorizationRequired(error)) {
    /** The server refuses a token that was made for it. Nobody can connect to it in another way. */
    return isExchanged ? { ...refuse('failed'), isFinal: true } : refuse('needs_connection');
  }
  return refuse('failed');
}

const kindOfTool = (tool: MCPDirectTool | null): ToolKind | null =>
  tool && kindOf(tool.hints, tool.isServerSilent);

/**
 * A signal that ends with another one until it is let go. The MCP client cancels every request it
 * has made with a signal when that ends, also those which are long done.
 */
function follow(source: AbortSignal): { signal: AbortSignal; release: () => void } {
  const controller = new AbortController();
  const stop = () => controller.abort(source.reason);
  if (source.aborted) {
    stop();
  }
  source.addEventListener('abort', stop, { once: true });
  return {
    signal: controller.signal,
    release: () => source.removeEventListener('abort', stop),
  };
}

/** Ends with the signal even when the work does not, which then goes on unheard. */
function orAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) {
      stop();
    }
    signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

/**
 * The calls of live artifacts. A page names one of the calls that are stored with its version and
 * the values of its parameters. Everything else is read here, for the signed-in person, at each
 * request: access, settings, whose server it is, what the tool is said to do and what they allowed.
 */
export function createLiveService({
  db,
  check,
  logger,
  countCall,
  approveTool,
  openServers,
}: LiveServiceDeps): LiveService {
  const places = new Places();

  const canUseServers = ({ user }: ArtifactCaller): Promise<boolean> =>
    checkAccess({
      user,
      permissionType: PermissionTypes.MCP_SERVERS,
      permissions: [Permissions.USE],
      getRoleByName: db.getRoleByName,
    });

  /** What is read before the access check has answered is only used once it has allowed the call. */
  async function open(
    caller: ArtifactCaller,
    id: string,
    number: number,
  ): Promise<ArtifactOutcome<OpenLive>> {
    const settings = liveSettingsOf(caller);
    if (!settings.enabled) {
      return fail('live_disabled');
    }
    const artifact = await db.getArtifact(id);
    if (!artifact) {
      return fail('not_found');
    }
    const { user } = caller;
    const [access, version, consent, canUse] = await Promise.all([
      check(user, artifact._id.toString(), 'content'),
      db.getArtifactVersion(artifact, number),
      db.getArtifactConsent({ artifactId: artifact.artifactId, user: user.id }),
      canUseServers(caller),
    ]);
    if (!access.ok) {
      return access;
    }
    if (!version) {
      return fail('version_not_found');
    }
    if (!canUse) {
      return fail('live_disabled');
    }
    const live: TArtifactLive = version.live ? readCalls(version.live.calls) : { calls: {} };
    const calls = new Map(Object.entries(live.calls));
    const publisher = version.createdBy.user.toString();
    const page = digestPage(publisher, calls.values());
    return {
      ok: true,
      value: {
        artifact,
        version,
        calls,
        publisher,
        page,
        consent,
        settings,
        origin: getOrigin(version, user.id),
      },
    };
  }

  const limitsOf = ({ config }: ArtifactCaller) =>
    resolveMCPAppOperationLimits(config.mcpAppSandbox?.operationLimits);

  /** All calls of a request begin together, so they have one end. */
  const endingOf = (session: LiveSession, { mcp }: LiveSettings, signal: AbortSignal): Ending => {
    const ms = Math.min(mcp.callTimeoutMs, limitsOf(session).timeoutMs);
    return { signal, timeout: AbortSignal.timeout(ms) };
  };

  /** Null when time is up. */
  async function readServers(
    session: LiveSession,
    calls: OpenLive['calls'],
    { signal, timeout }: Ending,
  ): Promise<{
    states: Map<string, LiveServerState>;
    owners: Map<string, ServerOwner>;
  } | null> {
    const names = [...new Set([...calls.values()].map(({ server }) => server))];
    let states: Map<string, LiveServerState>;
    try {
      const both = AbortSignal.any([signal, timeout]);
      states = await orAborted(openServers(session, names), both);
    } catch (error) {
      if (signal.aborted || !timeout.aborted) {
        throw error;
      }
      return null;
    }
    const owners = new Map<string, ServerOwner>();
    states.forEach((state, name) => {
      const owner = state.ok ? state.server.owner : state.owner;
      if (owner) {
        owners.set(name, owner);
      }
    });
    return { states, owners };
  }

  /** The servers of all calls of the version, because they decide together what is allowed. */
  async function openAll(
    session: LiveSession,
    { calls, settings }: Pick<OpenLive, 'calls' | 'settings'>,
    ending: Ending,
  ): Promise<FindServer> {
    const servers = await readServers(session, calls, ending);
    if (!servers) {
      return () => refuse('timeout');
    }
    const { states, owners } = servers;
    const isMixed = findConflict(owners).length > 0;
    return ({ server: name, tool }) => {
      const state: LiveServerState | undefined = states.get(name);
      /** First, so that nobody is asked to connect to a server that the page may not use anyway. */
      if (!state || isMixed) {
        return refuse('not_allowed');
      }
      if (!state.ok) {
        return refuse(state.code);
      }
      return isAllowed(settings.mcp, state.server.owner, name, tool)
        ? state
        : refuse('not_allowed');
    };
  }

  /**
   * Runs one piece of work on a server within the limits of this person. Waiting for a place takes
   * of the same time, and a place is given back only when the work has really ended.
   */
  async function within<T>(
    caller: ArtifactCaller,
    { artifactId, settings }: { artifactId: string; settings: LiveSettings },
    { purpose, server, signal, timeout }: Ending & { purpose: 'ask' | 'run'; server: LiveServer },
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<{ ok: true; value: T } | Failed> {
    const { signal: both, release } = follow(AbortSignal.any([signal, timeout]));
    const { mcp } = settings;
    const { maxActive, maxActivePerUser = Math.ceil(maxActive / 2) } = limitsOf(caller);
    const { maxActivePerServer = Math.ceil(maxActive / 2) } = mcp;
    const person = ['user', caller.user.tenantId ?? '', caller.user.id];
    const place = ['server', caller.user.tenantId ?? '', server.id];
    const needs: Need[] = [
      ['all', maxActive],
      [JSON.stringify(person), maxActivePerUser],
      /** One server that is slow for everybody must not take the places of all others. */
      [JSON.stringify(place), maxActivePerServer],
      /** Nor may one person take all places of a server, with several artifacts. */
      [JSON.stringify([...person, ...place]), Math.ceil(maxActivePerServer / 2)],
      [JSON.stringify([...person, artifactId, purpose, server.name]), mcp.parallelPerServer],
    ];
    let hasPlace = false;
    try {
      const leave = await places.take(needs, both);
      hasPlace = true;
      const running = work(both).finally(leave);
      return { ok: true, value: await orAborted(running, both) };
    } catch (error) {
      if (signal.aborted) {
        throw signal.reason;
      }
      if (timeout.aborted) {
        return refuse(hasPlace ? 'timeout' : 'busy');
      }
      return reasonOf(error, server);
    } finally {
      release();
    }
  }

  /**
   * Asks the rules before anything connects to the server, as if no other tool had the short name
   * of this one. Whether one has is seen in the server's list, for `isStillApproved`.
   */
  const isApproved = (session: LiveSession, request: ToolRequest, signal: AbortSignal) =>
    approveTool(session, { ...request, catalog: [request.tool] }, signal);

  const isStillApproved = async (
    session: LiveSession,
    request: ToolRequest,
    catalog: readonly string[],
    signal: AbortSignal,
  ) => !isShortNameTaken(request, catalog) || approveTool(session, { ...request, catalog }, signal);

  async function ask(session: LiveSession, live: OpenLive, signal: AbortSignal): Promise<Asked> {
    const { artifact, version, calls, publisher, consent, settings, origin } = live;
    const { artifactId } = artifact;
    const makerId = artifact.author.toString();
    const ending = endingOf(session, live.settings, signal);
    const find = await openAll(session, live, ending);

    const describe = async ([name, call]: [string, TLiveCall]) => {
      const found = find(call);
      if (!found.ok) {
        return { name, call, code: found.code };
      }
      const { server } = found;
      const { tool } = call;
      const place = { ...ending, server, purpose: 'ask' as const };
      const looked = await within(session, { artifactId, settings }, place, async (limit) => {
        const request = { server: server.name, tool, args: sampleArguments(call), origin };
        if (!(await isApproved(session, request, limit))) {
          return null;
        }
        return server.use(
          async ({ findTool, listTools }) =>
            (await isStillApproved(session, request, listTools(), limit))
              ? kindOfTool(findTool(tool))
              : null,
          limit,
        );
      });
      if (!looked.ok) {
        return { name, call, code: looked.code };
      }
      return looked.value
        ? {
            name,
            call,
            server,
            kind: looked.value,
            seen: digestSeen(publisher, call, server, looked.value),
          }
        : { name, call, code: 'not_allowed' as const };
    };
    const described = await Promise.all([...calls].map(describe));
    const answers = consent?.answers ?? [];
    const answer = answers.find((given) => given.page === live.page);
    /** What `run` goes by, and only without it the latest answer for another page. */
    const known = (answer ? [answer] : answers).flatMap((given) => given.calls);
    const authors = described.flatMap((entry) => entry.server?.authorId ?? []);
    const names = await db.getUserNames([makerId, publisher, ...authors]);

    const missing: TLiveQuestion['missing'] = [];
    const offers: TLiveOffer[] = [];
    const offered: Asked['offered'] = [];
    let isAnswered = true;
    for (const { name, call, code, server, kind, seen } of described) {
      if (!server) {
        missing.push({ name, server: call.server, code });
        continue;
      }
      const { owner, authorId, isShared, getsSignIn } = server;
      const isSeen = (given: { seen: string }) => seen.includes(given.seen);
      const isTheirs = owner !== 'other' || authorId === session.user.id;
      const ownerName = isTheirs || !authorId ? undefined : names.get(authorId);
      offered.push({ name, seen: seen[0], call: digestCall(call) });
      isAnswered &&= answer?.calls.some(isSeen) === true;
      offers.push({
        name,
        server: call.server,
        tool: call.tool,
        arguments: call.arguments,
        params: call.params,
        owner,
        ...(ownerName && { ownerName }),
        isShared,
        ...(getsSignIn && { getsSignIn }),
        kind,
        isAllowed: known.find(isSeen)?.isAllowed === true,
      });
    }
    const nameOf = (id: string) => ({ id, ...(names.has(id) && { name: names.get(id) }) });
    const about = {
      user: session.user.id,
      maker: nameOf(makerId),
      ...(artifact.copiedFrom && makerId === session.user.id && { isCopy: true as const }),
      publisher: nameOf(publisher),
      missing,
    };
    const stampFor = (revision: string | null) => stampOf(version.number, about, offered, revision);
    return {
      offered,
      stampFor,
      question: {
        ...about,
        publishedAt: version.createdAt.toISOString(),
        offers,
        isAnswered,
        stamp: stampFor(consent?.revision ?? null),
      },
    };
  }

  /** One call, from what the page has sent to what it gets. */
  async function call(
    session: LiveSession,
    live: OpenLive,
    find: () => Promise<FindServer>,
    { name, params = {} }: TLiveRequest['calls'][number],
    ending: Ending,
  ): Promise<TLiveAnswer> {
    const { publisher, settings, origin } = live;
    const { artifactId } = live.artifact;
    const answer = live.consent?.answers.find((given) => given.page === live.page);
    /** Without one nothing is looked at, so that a page cannot learn who has which server. */
    if (!answer) {
      return refuse('declined');
    }
    const declared = live.calls.get(name);
    if (!declared) {
      return refuse('not_allowed');
    }
    const args = buildArguments(declared, params);
    if (!args) {
      return refuse('invalid_params');
    }
    const digest = digestCall(declared);
    const allowed = answer.calls.filter((given) => given.isAllowed && given.call === digest);
    /** The same for a call that they have left out, or of which they were told that it cannot run. */
    if (allowed.length === 0) {
      return refuse('declined');
    }
    const found = (await find())(declared);
    if (!found.ok) {
      return found;
    }
    const { server } = found;
    const { tool } = declared;
    const hasAllowed = (kind: ToolKind) => {
      const seen = digestSeen(publisher, declared, server, kind);
      return allowed.some((given) => seen.includes(given.seen));
    };
    if (!KINDS.some(hasAllowed)) {
      return refuse('declined');
    }
    const done = await within(
      session,
      { artifactId, settings },
      { ...ending, server, purpose: 'run' },
      async (limit): Promise<TLiveAnswer> => {
        const request = { server: server.name, tool, args, origin };
        if (!(await isApproved(session, request, limit))) {
          return refuse('not_allowed');
        }
        const isWithin = () =>
          countCall({ user: session.user, artifactId, serverId: server.id }, settings.mcp);
        /** Here before the server is used, because that alone can ask the identity provider. */
        if (server.isExchanged && !(await isWithin())) {
          return refuse('busy');
        }
        return server.use(async ({ findTool, listTools, callTool }): Promise<TLiveAnswer> => {
          const kind = kindOfTool(findTool(tool));
          if (!kind) {
            return refuse('not_allowed');
          }
          if (!hasAllowed(kind)) {
            return refuse('declined');
          }
          if (!(await isStillApproved(session, request, listTools(), limit))) {
            return refuse('not_allowed');
          }
          if (!server.isExchanged && !(await isWithin())) {
            return refuse('busy');
          }
          const result = await callTool(tool, args);
          if (result.isError) {
            return refuse('failed');
          }
          const shaped = shape(result);
          const size = Buffer.byteLength(JSON.stringify(shaped));
          return size > settings.mcp.maxResultKB * KB
            ? refuse('too_large')
            : { ok: true, result: shaped };
        }, limit);
      },
    );
    return done.ok ? done.value : done;
  }

  /** Why a changed call cannot be declared, or the name that its server has for the tool. */
  async function reviewCall(
    session: LiveSession,
    call: TLiveCall,
    state: LiveServerState | undefined,
    { agent, artifactId = '', origin }: Pick<Declared, 'agent' | 'artifactId' | 'origin'>,
    ending: Ending,
  ): Promise<{ ok: true; tool: string } | { ok: false; reason: Refusal }> {
    if (!state?.ok) {
      return { ok: false, reason: state?.code ?? 'not_allowed' };
    }
    const settings = liveSettingsOf(session);
    const { server } = state;
    const place = { ...ending, server, purpose: 'ask' as const };
    const looked = await within(session, { artifactId, settings }, place, async (limit) => {
      const found = await server.use(async ({ findTool, listTools }) => {
        const catalog = listTools();
        const names = findOwnTools(catalog, server.name, agent);
        const tool = names.get(call.tool);
        const usable = [...new Set(names.values())].filter(
          (name) =>
            kindOfTool(findTool(name)) !== null &&
            isAllowed(settings.mcp, server.owner, server.name, name),
        );
        return { tool, usable, catalog };
      }, limit);
      const { tool, usable, catalog } = found;
      if (tool === undefined || !usable.includes(tool)) {
        return { tool: null, usable, isOwn: tool !== undefined };
      }
      const request = { server: server.name, tool, args: sampleArguments(call), catalog, origin };
      return (await approveTool(session, request, limit)) ? { tool } : null;
    });
    if (!looked.ok) {
      return { ok: false, reason: looked.code };
    }
    if (!looked.value) {
      return { ok: false, reason: 'asks_first' };
    }
    const { tool } = looked.value;
    return tool === null ? { ok: false, reason: looked.value } : { ok: true, tool };
  }

  return {
    async review(session, { live, kept, agent, artifactId, origin }, signal) {
      const settings = liveSettingsOf(session);
      if (!settings.enabled) {
        return fail('live_disabled');
      }
      const before = new Map(
        Object.entries(kept?.calls ?? {}).map(([name, call]) => [name, digestCall(call)]),
      );
      const calls = new Map(Object.entries(live.calls));
      const changed = [...calls].filter(([name, call]) => before.get(name) !== digestCall(call));
      if (changed.length === 0) {
        return { ok: true, value: live };
      }
      if (!(await canUseServers(session))) {
        return fail('live_disabled');
      }
      /** Before anything connects to a server that the agent has nothing to do with. */
      const foreign = changed.filter(
        ([, { server }]) => agent && namesOf(agent, server).length === 0,
      );
      if (foreign.length > 0) {
        return refuseCalls(
          foreign.map(([name, call]) => explainCall(name, call, 'not_own', agent !== undefined)),
        );
      }
      const ending = endingOf(session, settings, signal);
      const servers = await readServers(session, calls, ending);
      const conflict = servers && explainConflict(servers.owners);
      if (conflict) {
        return refuseCalls([conflict]);
      }
      const unknown = [...calls].filter(
        ([name, call]) =>
          before.get(name) === digestCall(call) && servers && !servers.owners.has(call.server),
      );
      const isMixed = changed.some(([, { server }]) =>
        unknown.some(([, other]) => other.server !== server),
      );
      if (isMixed) {
        return refuseCalls(unknown.map(([name, { server }]) => explainUnknown(name, server)));
      }
      const reviewed = await Promise.all(
        changed.map(async ([name, call]) => {
          const state = servers
            ? servers.states.get(call.server)
            : { ok: false as const, code: 'failed' as const };
          const place = { agent, artifactId, origin };
          const result = await reviewCall(session, call, state, place, ending);
          return { name, call, result };
        }),
      );
      const faults: string[] = [];
      for (const { name, call, result } of reviewed) {
        if (result.ok) {
          calls.set(name, { ...call, tool: result.tool });
        } else {
          faults.push(explainCall(name, call, result.reason, agent !== undefined));
        }
      }
      return faults.length > 0
        ? refuseCalls(faults)
        : { ok: true, value: { calls: Object.fromEntries(calls) } };
    },

    async ask(session, id, number, signal) {
      const opened = await open(session, id, number);
      return opened.ok
        ? { ok: true, value: (await ask(session, opened.value, signal)).question }
        : opened;
    },

    async answer(session, id, number, { stamp, allow }, { audit, signal }) {
      const opened = await open(session, id, number);
      if (!opened.ok) {
        return opened;
      }
      const { artifact, version, publisher, page, consent, settings } = opened.value;
      const { question, offered, stampFor } = await ask(session, opened.value, signal);
      const names = new Set(offered.map(({ name }) => name));
      if (question.stamp !== stamp || !allow.every((name) => names.has(name))) {
        return { ok: false, error: { code: 'live_changed', question } };
      }
      const chosen = new Set(allow);
      const calls = offered.map(({ name, call, seen }) => ({
        call,
        seen,
        isAllowed: chosen.has(name),
      }));
      const expiresAt = new Date(Date.now() + settings.consentDays * DAY_MS);
      const others = (consent?.answers ?? []).filter((given) => given.page !== page);
      /** First, because without the entry nothing may be allowed where the log is required. */
      await audit({
        action: 'artifact_consent.given',
        severity: 'info',
        target: { type: 'artifact', id: artifact.artifactId },
        metadata: {
          version: version.number,
          publisher,
          calls: JSON.stringify(
            question.offers
              .filter(({ name }) => chosen.has(name))
              .map(({ server, tool, owner, kind }) => [server, tool, owner, kind]),
          ),
        },
      });
      const revision = await db.saveArtifactConsent({
        artifactId: artifact.artifactId,
        user: session.user.id,
        answers: [{ page, calls, expiresAt }, ...others].slice(0, MAX_ANSWERS),
        revision: consent?.revision ?? null,
      });
      /** They have answered elsewhere or taken their consent back while this was looked at. */
      if (!revision) {
        const again = await open(session, id, number);
        if (!again.ok) {
          return again;
        }
        const now = await ask(session, again.value, signal);
        return { ok: false, error: { code: 'live_changed', question: now.question } };
      }
      const offers = question.offers.map((offer) => ({
        ...offer,
        isAllowed: chosen.has(offer.name),
      }));
      return {
        ok: true,
        value: { ...question, offers, isAnswered: true, stamp: stampFor(revision) },
      };
    },

    /** A server that they do not have counts as somebody else's, and so does every failure. */
    async mayJoin(session, outer, inner) {
      const settings = liveSettingsOf(session);
      const calls = Object.values(readCalls(inner.calls).calls);
      if (calls.length === 0 || !settings.enabled) {
        return false;
      }
      const all = [...calls, ...Object.values(readCalls(outer.calls).calls)];
      const names = [...new Set(all.map(({ server }) => server))];
      const { timeout } = endingOf(session, settings, new AbortController().signal);
      try {
        if (!(await orAborted(canUseServers(session), timeout))) {
          return false;
        }
        const states = await orAborted(openServers(session, names), timeout);
        return [...states.values()].every((state) => {
          const owner = state.ok ? state.server.owner : state.owner;
          return owner === 'deployment' || owner === 'viewer';
        });
      } catch (error) {
        logger.error('[exhibit] The servers of a page are not known', getSafeErrorMetadata(error));
        return false;
      }
    },

    async withdraw({ user }, id, audit) {
      const withdrawn = await db.deleteArtifactConsent({ artifactId: id, user: user.id });
      if (withdrawn) {
        await audit({
          action: 'artifact_consent.withdrawn',
          severity: 'info',
          target: { type: 'artifact', id },
        });
      }
      return { withdrawn };
    },

    async run(session, id, number, { calls }, { begin, emit, signal }) {
      const opened = await open(session, id, number);
      if (!opened.ok) {
        return opened;
      }
      begin();
      const live = opened.value;
      const { artifact, version } = live;
      const ending = endingOf(session, live.settings, signal);
      /** Once for all calls, and only when one of them needs it. */
      let servers: Promise<FindServer> | undefined;
      const find = () => (servers ??= openAll(session, live, ending));
      await Promise.all(
        calls.map(async (asked, index) => {
          const answer = await call(session, live, find, asked, ending).catch((error: unknown) => {
            if (!signal.aborted) {
              logger.error('[exhibit] Live call failed', getSafeErrorMetadata(error));
            }
            return refuse('failed');
          });
          if (signal.aborted) {
            return;
          }
          const declared = live.calls.get(asked.name);
          logger.info('[exhibit] Live call', {
            userId: session.user.id,
            artifactId: artifact.artifactId,
            version: version.number,
            ...(declared && { server: declared.server, tool: declared.tool }),
            code: answer.ok ? 'ok' : answer.code,
          });
          emit(index, answer);
        }),
      );
      return { ok: true, value: null };
    },
  };
}
