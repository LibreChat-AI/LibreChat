import { z } from 'zod';
import {
  PRODUCT_SESSION_HEADER,
  pluginGuardFailureSchema,
  PRODUCT_SUBMISSION_HEADER,
} from 'librechat-data-provider';
import type { ApiKeyAuthRequest } from '~/apiKeys/middleware';
import type { ContextRequest } from '~/middleware/tenant';
import type { WorkerClaims } from '../responses/worker';
import type { MessageReaders } from '../hooks/source';
import type { RunGrant, RunKeys } from './context';
import type { ServerRequest } from '~/types/http';
import type { ChatTurnRecord } from './turn';
import { putResponseToolParameters, takeResponseToolParameters } from '~/middleware/sanitize';
import { createTurnRecord, isTurn, turnSchema } from './turn';
import { FIXED_APPROVAL_HEADER } from '~/schedules/resume';
import { FIXED_STREAM_HEADER } from '~/schedules/stream';
import { workerClaimsSchema } from '../responses/worker';
import { FIXED_STOP_HEADER } from '~/schedules/private';
import { requestUiLanguage } from '~/files/watermark';

/** Raised when a receiver of the previous version could no longer run the record as intended. */
export const RUN_HANDOVER_VERSION = 1;
/**
 * Of a turn whose private text is under its writer's own key, and of no other. A receiver that knows
 * version 1 only would leave that key out, so it has to refuse the turn before it starts.
 */
const OWN_KEY_VERSION = 2;
/**
 * Of a run whose messages plugins have to read, and of no other, whatever key its private text is
 * under. An older receiver would run it without comparing its own plugins, so it has to refuse.
 */
const READERS_VERSION = 3;

/** The protocols that can be handed over, each at the address its callers already use. */
export const RUN_HANDOVER_PATHS = {
  'chat.completions': '/api/agents/v1/chat/completions',
  responses: '/api/agents/v1/responses',
  /** Every turn of the chat route; `ChatTurnRecord.path` says which of its own routes. */
  chat: '/api/agents/chat',
  /** The first turn of a chat that was copied for another agent. */
  handoff: '/api/agents/session-handoff/confirmations',
} as const;

export type RunHandoverProtocol = keyof typeof RUN_HANDOVER_PATHS;

/** What a run reads from its request's headers. Credentials and cookies are never among them. */
export const RUN_HANDOVER_HEADERS: readonly string[] = [
  'accept',
  'accept-language',
  'content-type',
  'idempotency-key',
  'user-agent',
  'x-correlation-id',
  /** Which bound conversation an event goes on. Read only for a turn of the server's own trigger. */
  'x-lc-agent-event-binding',
  'x-lc-agent-event-source-key',
  'x-librechat-generation-protocol',
  'x-request-id',
  PRODUCT_SESSION_HEADER,
  PRODUCT_SUBMISSION_HEADER,
  /** References to a private schedule's run. An approval that carries the wrong one is refused. */
  FIXED_APPROVAL_HEADER,
  FIXED_STREAM_HEADER,
  FIXED_STOP_HEADER,
];

const isObject = (value: unknown): value is Record<string, unknown> =>
  value != null && typeof value === 'object' && !Array.isArray(value);

/** Checked for its kind only: the route's own validation reads the content. */
const objectSchema = z.custom<Record<string, unknown>>(isObject);

/** What sign-in records about the caller's key. */
type KeyFact = Extract<keyof ApiKeyAuthRequest, `apiKey${string}`>;

/**
 * Every one of them travels, because a run without one could do more than its key allows. A fact
 * that sign-in gains and this list lacks does not compile.
 */
const keyFacts = z.object({
  apiKeyId: z.string().min(1).optional(),
  apiKeyBound: z.boolean().optional(),
  apiKeyMCPStrict: z.boolean().optional(),
  apiKeyOwnChatsOnly: z.boolean().optional(),
} satisfies { [Fact in KeyFact]-?: z.ZodType<ApiKeyAuthRequest[Fact]> });

/** Whom the web process signed in, and with which key. */
export interface RunCaller extends Pick<ApiKeyAuthRequest, KeyFact> {
  userId: string;
  tenantId?: string;
  /** The caller's own sign-in token, for tools that act as them. */
  token?: { access_token: string; expires_at?: number };
}

/** One run as the web process hands it over. It holds the caller's rights, so it is never logged. */
export interface RunHandover {
  version: typeof RUN_HANDOVER_VERSION | typeof OWN_KEY_VERSION | typeof READERS_VERSION;
  protocol: RunHandoverProtocol;
  requestId: string;
  ip?: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  uiLanguage?: string;
  /** Function schemas the request sanitizer holds back until the route has checked them. */
  parameters?: { index: number; value: Record<string, unknown> }[];
  ticket: string;
  /** Exactly one of the two: a caller, or a queued response whose token was checked. */
  caller?: RunCaller;
  worker?: WorkerClaims;
  /** What the chat route's ingress established. Every turn has one, and no API run. */
  turn?: ChatTurnRecord;
  /** The plugins that have to read the run's messages. Left out where the web process has none. */
  readers?: MessageReaders;
  grant: RunGrantRecord;
}

/** `RunGrant` as it travels, its keys in base64. */
export interface RunGrantRecord {
  keys: { [Name in keyof RunKeys]: string };
  settings: Record<string, string>;
}

const keySchema = z.base64().length(44);
const grantSchema: z.ZodType<RunGrantRecord> = z.object({
  keys: z.object({ text: keySchema, usage: keySchema, actor: keySchema }),
  settings: z.record(z.string(), z.string()),
});

export const packRunGrant = ({ keys, settings }: RunGrant): RunGrantRecord => ({
  keys: {
    text: keys.text.toString('base64'),
    usage: keys.usage.toString('base64'),
    actor: keys.actor.toString('base64'),
  },
  settings: Object.fromEntries(settings),
});

export const openRunGrant = ({ keys, settings }: RunGrantRecord): RunGrant => ({
  keys: {
    text: Buffer.from(keys.text, 'base64'),
    usage: Buffer.from(keys.usage, 'base64'),
    actor: Buffer.from(keys.actor, 'base64'),
  },
  settings: new Map(Object.entries(settings)),
});

const callerSchema: z.ZodType<RunCaller> = keyFacts.extend({
  userId: z.string().min(1),
  tenantId: z.string().min(1).optional(),
  token: z
    .object({
      access_token: z.string().min(1),
      expires_at: z.number().optional(),
    })
    .optional(),
});

const readersSchema: z.ZodType<MessageReaders> = z.object({
  hooks: z
    .array(z.object({ plugin: z.string(), demand: pluginGuardFailureSchema.optional() }))
    .min(1),
  onGuardFailure: pluginGuardFailureSchema.optional(),
});

const VERSIONS = [RUN_HANDOVER_VERSION, OWN_KEY_VERSION, READERS_VERSION] as const;

const handoverSchema: z.ZodType<RunHandover> = z.object({
  version: z.literal(VERSIONS),
  protocol: z.enum(['chat.completions', 'responses', 'chat', 'handoff']),
  requestId: z.string().min(1),
  ip: z.string().optional(),
  headers: z.record(z.string(), z.string()),
  body: objectSchema,
  uiLanguage: z.string().min(1).optional(),
  parameters: z
    .array(z.object({ index: z.number().int().nonnegative(), value: objectSchema }))
    .optional(),
  ticket: z.string().min(1),
  caller: callerSchema.optional(),
  worker: workerClaimsSchema.optional(),
  turn: turnSchema.optional(),
  readers: readersSchema.optional(),
  grant: grantSchema,
});

export type RunHandoverRequest = ServerRequest &
  ApiKeyAuthRequest &
  Pick<ContextRequest, 'tenantId' | 'requestId'>;

export type RunHandoverResult =
  | { ok: true; value: RunHandover }
  | { ok: false; error: { code: 'invalid_run_handover' | 'unsupported_run_handover' } };

function pickHeaders(headers: RunHandoverRequest['headers']): Record<string, string> {
  const picked: Record<string, string> = {};
  for (const name of RUN_HANDOVER_HEADERS) {
    const value = headers[name];
    if (typeof value === 'string') picked[name] = value;
  }
  return picked;
}

/** The withheld schemas by the place of their tool, because the tools themselves are copied. */
function takeParameters(req: RunHandoverRequest): RunHandover['parameters'] {
  const withheld = takeResponseToolParameters(req);
  if (withheld.length === 0) return;
  const tools: unknown[] = Array.isArray(req.body?.tools) ? req.body.tools : [];
  return withheld.flatMap(({ tool, parameters }) => {
    const index = tools.indexOf(tool);
    return index < 0 || !isObject(parameters) ? [] : [{ index, value: parameters }];
  });
}

function readCaller(req: RunHandoverRequest, turn: boolean): RunHandover['caller'] {
  const { user } = req;
  if (!user) throw new Error('Only an authenticated request can be handed over');
  const tenantId = req.tenantId ?? user.tenantId;
  /** A turn's tokens stay with the web process, which renews them. Its ticket says whose they are. */
  const token = turn ? undefined : user.federatedTokens;
  return {
    userId: user.id,
    ...(tenantId ? { tenantId } : {}),
    ...keyFacts.parse(req),
    ...(token?.access_token
      ? {
          token: {
            access_token: token.access_token,
            ...(token.expires_at == null ? {} : { expires_at: token.expires_at }),
          },
        }
      : {}),
  };
}

const versionOf = ({ turn, readers }: Pick<RunHandover, 'turn' | 'readers'>) => {
  if (readers) return READERS_VERSION;
  return turn?.privateText?.key == null ? RUN_HANDOVER_VERSION : OWN_KEY_VERSION;
};

/** Collects what the rest of the route needs and cannot read again in the other process. */
export function createRunHandover(
  req: RunHandoverRequest,
  input: Pick<RunHandover, 'protocol' | 'requestId' | 'ticket' | 'worker' | 'readers' | 'grant'> &
    Pick<ChatTurnRecord, 'hasTokens'>,
): RunHandover {
  const parameters = takeParameters(req);
  const turn = isTurn(input.protocol) ? createTurnRecord(req, input.hasTokens) : undefined;
  const { readers } = input;
  const uiLanguage = requestUiLanguage(req);
  return {
    version: versionOf({ turn, readers }),
    protocol: input.protocol,
    requestId: input.requestId,
    ticket: input.ticket,
    headers: pickHeaders(req.headers),
    body: isObject(req.body) ? req.body : {},
    ...(uiLanguage ? { uiLanguage } : {}),
    ...(req.ip ? { ip: req.ip } : {}),
    ...(parameters?.length ? { parameters } : {}),
    ...(input.worker ? { worker: input.worker } : { caller: readCaller(req, turn != null) }),
    ...(turn ? { turn } : {}),
    ...(readers ? { readers } : {}),
    grant: input.grant,
  };
}

/** Reads a received record. A version this process does not know is told apart, for a retry. */
export function parseRunHandover(value: unknown): RunHandoverResult {
  if (!isObject(value) || typeof value.version !== 'number') {
    return { ok: false, error: { code: 'invalid_run_handover' } };
  }
  if (!VERSIONS.some((version) => version === value.version)) {
    return { ok: false, error: { code: 'unsupported_run_handover' } };
  }
  const parsed = handoverSchema.safeParse(value);
  if (
    !parsed.success ||
    (parsed.data.caller == null) === (parsed.data.worker == null) ||
    isTurn(parsed.data.protocol) !== (parsed.data.turn != null) ||
    versionOf(parsed.data) !== parsed.data.version
  ) {
    return { ok: false, error: { code: 'invalid_run_handover' } };
  }
  return { ok: true, value: parsed.data };
}

/**
 * Puts the request of a handed-over run back as its route expects it, apart from the user, whom
 * the receiver loads itself. Every header it arrived with is dropped, the service token first.
 */
export function restoreRunRequest(req: RunHandoverRequest, handover: RunHandover): void {
  const { body, parameters = [], caller } = handover;
  req.headers = { ...handover.headers };
  req.body = body;
  req.requestId = handover.requestId;
  if (handover.uiLanguage) req.uiLanguage = handover.uiLanguage;
  if (handover.ip) Object.defineProperty(req, 'ip', { value: handover.ip, configurable: true });
  if (caller) Object.assign(req, keyFacts.parse(caller));
  const tools: unknown[] = Array.isArray(body.tools) ? body.tools : [];
  const withheld = parameters.flatMap(({ index, value }) => {
    const tool = tools[index];
    return isObject(tool) ? [{ tool, parameters: value }] : [];
  });
  if (withheld.length > 0) putResponseToolParameters(req, withheld);
}
