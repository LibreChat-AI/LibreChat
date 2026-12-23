import {
  Permissions,
  PermissionTypes,
  exhibitsConfigSchema,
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
  TArtifactLive,
  TExhibitsConfig,
} from 'librechat-data-provider';
import type {
  AllMethods,
  LeanArtifact,
  ArtifactConsent,
  LeanArtifactVersion,
} from '@librechat/data-schemas';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { LiveServer, LiveServerState, LiveSession, OpenLiveServers } from './servers';
import type { ArtifactCaller, ArtifactFailed, ArtifactOutcome } from '../service';
import type { AdminAuditEvent } from '~/admin/audit';
import type { CheckArtifactAccess } from '../access';
import type { ServerOwner, ToolKind } from './rules';
import type { MCPDirectTool } from '~/mcp/apps';
import type { CountCall, Need } from './limits';
import type { ApproveTool } from './approve';
import { isAuthorizationRequired, toOpenIDReauthError } from '~/mcp/errors';
import { digestCall, digestPage, digestSeen, stampOf } from './consent';
import { OAuthPromptUnattendedError } from '~/mcp/oauth/unattended';
import { findConflict, isAllowed, kindOf } from './rules';
import { OpenIDReauthRequiredError } from '~/utils/oidc';
import { getSafeErrorMetadata } from '~/utils/errors';
import { checkAccess } from '~/middleware/access';
import { buildArguments } from './arguments';
import { settingsOf } from '../service';
import { readCalls } from './declare';
import { Places } from './limits';

const KB = 1024;
const DAY_MS = 86_400_000;
/** Only the latest are kept, so that the row cannot grow without end. */
const MAX_ANSWERS = 20;
const KINDS: readonly ToolKind[] = ['reads', 'silent'];

type LiveSettings = TExhibitsConfig['live'];
type Failed = { ok: false; code: TLiveCode };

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
  /** Also while live artifacts are switched off, and for an artifact they may not see any more. */
  withdraw: (
    caller: ArtifactCaller,
    id: string,
    audit: LiveAudit,
  ) => Promise<{ withdrawn: boolean }>;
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

/** A server of an earlier release may have left a configuration without this in the cache. */
const liveSettingsOf = (caller: ArtifactCaller): LiveSettings =>
  exhibitsConfigSchema.shape.live.parse(settingsOf(caller).live);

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

/** Text and structured data, and nothing that leads elsewhere, such as links, pages or images. */
function shape({ content, structuredContent }: CallToolResult): TLiveResult {
  return {
    content: content.flatMap((part) =>
      part.type === 'text' ? [{ type: part.type, text: part.text }] : [],
    ),
    ...(structuredContent && { structuredContent }),
  };
}

/** Whether signing in to the server, or to LibreChat again, could help. */
const needsConnection = (error: unknown): boolean =>
  toOpenIDReauthError(error) != null ||
  error instanceof OpenIDReauthRequiredError ||
  error instanceof OAuthPromptUnattendedError ||
  isAuthorizationRequired(error);

const kindOfTool = (tool: MCPDirectTool | null): ToolKind | null =>
  tool && kindOf(tool.hints, tool.isServerSilent);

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
    const [access, version, consent, canUseServers] = await Promise.all([
      check(user, artifact._id.toString(), 'content'),
      db.getArtifactVersion(artifact, number),
      db.getArtifactConsent({ artifactId: artifact.artifactId, user: user.id }),
      checkAccess({
        user,
        permissionType: PermissionTypes.MCP_SERVERS,
        permissions: [Permissions.USE],
        getRoleByName: db.getRoleByName,
      }),
    ]);
    if (!access.ok) {
      return access;
    }
    if (!version) {
      return fail('version_not_found');
    }
    if (!canUseServers) {
      return fail('live_disabled');
    }
    const live: TArtifactLive = version.live ? readCalls(version.live.calls) : { calls: {} };
    const calls = new Map(Object.entries(live.calls));
    const publisher = version.createdBy.user.toString();
    const page = digestPage(publisher, calls.values());
    return {
      ok: true,
      value: { artifact, version, calls, publisher, page, consent, settings },
    };
  }

  const limitsOf = ({ config }: ArtifactCaller) =>
    resolveMCPAppOperationLimits(config.mcpAppSandbox?.operationLimits);

  /** All calls of a request begin together, so they have one end. */
  const endingOf = (session: LiveSession, { mcp }: LiveSettings, signal: AbortSignal): Ending => {
    const ms = Math.min(mcp.callTimeoutMs, limitsOf(session).timeoutMs);
    return { signal, timeout: AbortSignal.timeout(ms) };
  };

  /** The servers of all calls of the version, because they decide together what is allowed. */
  async function openAll(
    session: LiveSession,
    { calls, settings }: Pick<OpenLive, 'calls' | 'settings'>,
    { signal, timeout }: Ending,
  ): Promise<FindServer> {
    const names = [...new Set([...calls.values()].map(({ server }) => server))];
    let states: Map<string, LiveServerState>;
    try {
      const both = AbortSignal.any([signal, timeout]);
      states = await orAborted(openServers(session, names), both);
    } catch (error) {
      if (signal.aborted || !timeout.aborted) {
        throw error;
      }
      return () => refuse('timeout');
    }
    const owners = new Map<string, ServerOwner>();
    states.forEach((state, name) => {
      const owner = state.ok ? state.server.owner : state.owner;
      if (owner) {
        owners.set(name, owner);
      }
    });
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
    { artifact, settings }: Pick<OpenLive, 'artifact' | 'settings'>,
    { purpose, server, signal, timeout }: Ending & { purpose: 'ask' | 'run'; server: LiveServer },
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<{ ok: true; value: T } | Failed> {
    const both = AbortSignal.any([signal, timeout]);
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
      [
        JSON.stringify([...person, artifact.artifactId, purpose, server.name]),
        mcp.parallelPerServer,
      ],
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
      return refuse(needsConnection(error) ? 'needs_connection' : 'failed');
    }
  }

  async function ask(session: LiveSession, live: OpenLive, signal: AbortSignal): Promise<Asked> {
    const { artifact, version, calls, publisher, consent } = live;
    const makerId = artifact.author.toString();
    const ending = endingOf(session, live.settings, signal);
    const find = await openAll(session, live, ending);

    const describe = async ([name, call]: [string, TLiveCall]) => {
      const found = find(call);
      if (!found.ok) {
        return { name, call, code: found.code };
      }
      const { server } = found;
      const { tool, arguments: fixed, params } = call;
      const samples = Object.entries(params).map(([key, param]) => [key, sampleOf(param)]);
      const place = { ...ending, server, purpose: 'ask' as const };
      const looked = await within(session, live, place, async (limit) => {
        const request = {
          server: server.name,
          tool,
          args: { ...fixed, ...Object.fromEntries(samples) },
        };
        return (await approveTool(session, request, limit))
          ? kindOfTool(await server.use(async ({ findTool }) => findTool(tool), limit))
          : null;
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
    for (const { name, call, code, server, kind, seen } of described) {
      if (!server) {
        missing.push({ name, server: call.server, code });
        continue;
      }
      const { owner, authorId, isShared } = server;
      const isTheirs = owner !== 'other' || authorId === session.user.id;
      const ownerName = isTheirs || !authorId ? undefined : names.get(authorId);
      offered.push({ name, seen, call: digestCall(call) });
      offers.push({
        name,
        server: call.server,
        tool: call.tool,
        arguments: call.arguments,
        params: call.params,
        owner,
        ...(ownerName && { ownerName }),
        isShared,
        kind,
        isAllowed: known.find((given) => given.seen === seen)?.isAllowed === true,
      });
    }
    const nameOf = (id: string) => ({ id, ...(names.has(id) && { name: names.get(id) }) });
    const about = {
      user: session.user.id,
      maker: nameOf(makerId),
      publisher: nameOf(publisher),
      missing,
    };
    const stampFor = (revision: string | null) => stampOf(version.number, about, offered, revision);
    const isAnswered = (seen: string) => answer?.calls.some((given) => given.seen === seen);
    return {
      offered,
      stampFor,
      question: {
        ...about,
        publishedAt: version.createdAt.toISOString(),
        offers,
        isAnswered: offered.every(({ seen }) => isAnswered(seen)),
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
    const { artifact, publisher, settings } = live;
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
      return allowed.some((given) => given.seen === seen);
    };
    if (!KINDS.some(hasAllowed)) {
      return refuse('declined');
    }
    const done = await within(
      session,
      live,
      { ...ending, server, purpose: 'run' },
      async (limit): Promise<TLiveAnswer> => {
        if (!(await approveTool(session, { server: server.name, tool, args }, limit))) {
          return refuse('not_allowed');
        }
        return server.use(async ({ findTool, callTool }): Promise<TLiveAnswer> => {
          const kind = kindOfTool(findTool(tool));
          if (!kind) {
            return refuse('not_allowed');
          }
          if (!hasAllowed(kind)) {
            return refuse('declined');
          }
          const { artifactId } = artifact;
          const counted = { user: session.user, artifactId, serverId: server.id };
          if (!(await countCall(counted, settings.mcp))) {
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

  return {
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
