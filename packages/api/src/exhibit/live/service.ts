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
import { OAuthPromptUnattendedError } from '~/mcp/oauth/unattended';
import { findConflict, isAllowed, kindOf } from './rules';
import { OpenIDReauthRequiredError } from '~/utils/oidc';
import { digestCall, stampOf, trusts } from './consent';
import { getSafeErrorMetadata } from '~/utils/errors';
import { checkAccess } from '~/middleware/access';
import { buildArguments } from './arguments';
import { settingsOf } from '../service';
import { readCalls } from './declare';
import { Places } from './limits';

const KB = 1024;
const DAY_MS = 86_400_000;
/** Only the latest are kept, so that the row cannot grow without end. */
const MAX_PUBLISHERS = 50;
const KINDS: readonly ToolKind[] = ['reads', 'silent'];

type LiveSettings = TExhibitsConfig['live'];
type Failed = { ok: false; code: TLiveCode };

/** A version whose page may make calls, for a person who may see it. */
interface OpenLive {
  artifact: LeanArtifact;
  version: LeanArtifactVersion;
  calls: Map<string, TLiveCall>;
  consent: ArtifactConsent | null;
  settings: LiveSettings;
}

/** Writes to the audit log what a person has allowed or taken back. */
export type LiveAudit = (event: AdminAuditEvent) => Promise<void>;

export interface LiveService {
  /** What this person has to be asked before the page of this version may call anything. */
  ask: (
    session: LiveSession,
    id: string,
    number: number,
  ) => Promise<ArtifactOutcome<TLiveQuestion>>;
  /** Keeps their answer to exactly the question that `ask` gave. */
  answer: (
    session: LiveSession,
    id: string,
    number: number,
    consent: TLiveConsent,
    audit: LiveAudit,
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
    return { ok: true, value: { artifact, version, calls, consent, settings } };
  }

  /** The servers of all calls of the version, because they decide together what is allowed. */
  async function openAll(
    session: LiveSession,
    { calls, settings }: Pick<OpenLive, 'calls' | 'settings'>,
  ): Promise<(call: TLiveCall) => { ok: true; server: LiveServer } | Failed> {
    const names = [...new Set([...calls.values()].map(({ server }) => server))];
    const states = await openServers(session, names);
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
   * Runs one piece of work on a server within the limits of this person. Time begins with the wait
   * for a place, and a place is given back only when the work has really ended.
   */
  async function within<T>(
    { config, user }: ArtifactCaller,
    settings: LiveSettings,
    { page, server, signal }: { page: string; server: LiveServer; signal: AbortSignal },
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<{ ok: true; value: T } | Failed> {
    const limits = resolveMCPAppOperationLimits(config.mcpAppSandbox?.operationLimits);
    const timeout = AbortSignal.timeout(Math.min(settings.mcp.callTimeoutMs, limits.timeoutMs));
    const both = AbortSignal.any([signal, timeout]);
    const { maxActive, maxActivePerUser = Math.ceil(maxActive / 2) } = limits;
    const needs: Need[] = [
      ['all', maxActive],
      [JSON.stringify(['user', user.tenantId ?? '', user.id]), maxActivePerUser],
      [JSON.stringify(['page', page, server.name]), settings.mcp.parallelPerServer],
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

  async function ask(
    session: LiveSession,
    { artifact, version, calls, consent, settings }: OpenLive,
  ): Promise<{ question: TLiveQuestion; digests: Map<string, string> }> {
    const publisherId = version.createdBy.user.toString();
    const makerId = artifact.author.toString();
    const find = await openAll(session, { calls, settings });
    const { signal } = new AbortController();
    const page = `${artifact.artifactId}:ask`;

    const describe = async ([name, call]: [string, TLiveCall]) => {
      const found = find(call);
      if (!found.ok) {
        return { name, call, code: found.code };
      }
      const { server } = found;
      const { tool, arguments: fixed, params } = call;
      const samples = Object.entries(params).map(([key, param]) => [key, sampleOf(param)]);
      const looked = await within(session, settings, { page, server, signal }, async (limit) => {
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
        ? { name, call, server, kind: looked.value, digest: digestCall(call, server, looked.value) }
        : { name, call, code: 'not_allowed' as const };
    };
    const described = await Promise.all([...calls].map(describe));
    const known: Pick<ArtifactConsent, 'calls' | 'declined'> = trusts(consent, publisherId)
      ? consent
      : { calls: [], declined: [] };
    const answered = new Set([...known.calls, ...known.declined]);
    const authors = described.flatMap((entry) => entry.server?.authorId ?? []);
    const names = await db.getUserNames([makerId, publisherId, ...authors]);

    const missing: TLiveQuestion['missing'] = [];
    const offers: { offer: TLiveOffer; digest: string }[] = [];
    for (const { name, call, code, server, kind, digest } of described) {
      if (!server) {
        missing.push({ name, server: call.server, code });
        continue;
      }
      const { owner, authorId, isShared } = server;
      const isTheirs = owner !== 'other' || authorId === session.user.id;
      const ownerName = isTheirs || !authorId ? undefined : names.get(authorId);
      offers.push({
        digest,
        offer: {
          name,
          server: call.server,
          tool: call.tool,
          arguments: call.arguments,
          params: call.params,
          owner,
          ...(ownerName && { ownerName }),
          isShared,
          kind,
          isAllowed: known.calls.includes(digest),
        },
      });
    }
    const nameOf = (id: string) => ({ id, ...(names.has(id) && { name: names.get(id) }) });
    const about = { maker: nameOf(makerId), publisher: nameOf(publisherId), missing };
    return {
      digests: new Map(offers.map(({ offer, digest }) => [offer.name, digest])),
      question: {
        ...about,
        publishedAt: version.createdAt.toISOString(),
        offers: offers.map(({ offer }) => offer),
        isAnswered: offers.every(({ digest }) => answered.has(digest)),
        stamp: stampOf(version.number, about, offers),
      },
    };
  }

  /** One call, from what the page has sent to what it gets. */
  async function call(
    session: LiveSession,
    { artifact, calls, consent, settings }: OpenLive & { consent: ArtifactConsent },
    find: Awaited<ReturnType<typeof openAll>>,
    { name, params = {} }: TLiveRequest['calls'][number],
    { page, signal }: { page: string; signal: AbortSignal },
  ): Promise<TLiveAnswer> {
    const declared = calls.get(name);
    if (!declared) {
      return refuse('not_allowed');
    }
    const args = buildArguments(declared, params);
    if (!args) {
      return refuse('invalid_params');
    }
    const found = find(declared);
    if (!found.ok) {
      return found;
    }
    const { server } = found;
    const { tool } = declared;
    const hasAllowed = (kind: ToolKind) =>
      consent.calls.includes(digestCall(declared, server, kind));
    if (!KINDS.some(hasAllowed)) {
      return refuse('declined');
    }
    const done = await within(
      session,
      settings,
      { page, server, signal },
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
    async ask(session, id, number) {
      const opened = await open(session, id, number);
      return opened.ok ? { ok: true, value: (await ask(session, opened.value)).question } : opened;
    },

    async answer(session, id, number, { stamp, allow }, audit) {
      const opened = await open(session, id, number);
      if (!opened.ok) {
        return opened;
      }
      const { artifact, version, consent, settings } = opened.value;
      const { question, digests } = await ask(session, opened.value);
      if (question.stamp !== stamp || !allow.every((name) => digests.has(name))) {
        return { ok: false, error: { code: 'live_changed', question } };
      }
      const chosen = new Set(allow);
      const digestsOf = (isWanted: (name: string) => boolean): string[] =>
        [...digests].flatMap(([name, digest]) => (isWanted(name) ? [digest] : []));
      const publisher = question.publisher.id;
      const others = (consent?.publishers ?? []).filter((known) => known !== publisher);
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
      await db.saveArtifactConsent({
        artifactId: artifact.artifactId,
        user: session.user.id,
        publishers: [publisher, ...others].slice(0, MAX_PUBLISHERS),
        calls: digestsOf((name) => chosen.has(name)),
        declined: digestsOf((name) => !chosen.has(name)),
        expiresAt: new Date(Date.now() + settings.consentDays * DAY_MS),
      });
      const offers = question.offers.map((offer) => ({
        ...offer,
        isAllowed: chosen.has(offer.name),
      }));
      return {
        ok: true,
        value: { ...question, offers, isAnswered: true },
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
      const { artifact, version, consent } = opened.value;
      const publisher = version.createdBy.user.toString();
      /** Without consent nothing else is looked at, so that a page cannot learn who has what. */
      if (!trusts(consent, publisher)) {
        calls.forEach((_call, index) => emit(index, refuse('declined')));
        return { ok: true, value: null };
      }
      const live = { ...opened.value, consent };
      const find = await openAll(session, live);
      const page = { page: `${artifact.artifactId}:${crypto.randomUUID()}`, signal };
      await Promise.all(
        calls.map(async (asked, index) => {
          const answer = await call(session, live, find, asked, page).catch((error: unknown) => {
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
