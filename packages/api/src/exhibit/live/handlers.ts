import { z } from 'zod';
import { EXHIBITS_CONFIG_KEY, exhibitsConfigSchema } from 'librechat-data-provider';
import type { TArtifactError, TLiveLine, TLiveWithdrawal } from 'librechat-data-provider';
import type { RateLimitRequestHandler } from 'express-rate-limit';
import type { AppConfig, IUser } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { LimiterDependencies } from '~/middleware/limiter';
import type { LiveAudit, LiveService } from './service';
import type { RecordAuditEntry } from '~/admin/audit';
import type { UsageWriter } from '~/insights/record';
import type { ServerRequest } from '~/types/http';
import type { ArtifactFailed } from '../service';
import type { LiveSession } from './servers';
import { createAdminAuditEmitter, isAuditFailClosed } from '~/admin/audit';
import { attachCancellation } from '~/mcp/apps/controller';
import { getSafeErrorMetadata } from '~/utils/errors';
import { createLimiter } from '~/middleware/limiter';
import { createTurnUsage } from '~/insights/record';

/** What the host collects in one moment. */
const MAX_CALLS = 10;
/** An artifact declares fewer calls than this. */
const MAX_NAMES = 100;

const NAME = z.string().min(1).max(128);
const NUMBER = z.coerce.number().int().min(1);

const runSchema = z
  .object({
    calls: z
      .array(
        z.object({ name: NAME, params: z.record(z.string(), z.unknown()).optional() }).strict(),
      )
      .min(1)
      .max(MAX_CALLS),
  })
  .strict();

const answerSchema = z
  .object({ stamp: z.string().min(1).max(128), allow: z.array(NAME).max(MAX_NAMES) })
  .strict();

/** Whose consent it is, if the client says so: another person can have signed in meanwhile. */
const withdrawSchema = z.object({ user: z.string().min(1).max(128).optional() }).strict();

type LiveRequest = ServerRequest & { params: Record<string, string | undefined> };
type Connect = LiveSession['connect'];
type Handler = (req: LiveRequest, res: Response) => Promise<void>;
/** The signal ends when the client leaves. */
type Work = (req: LiveRequest, res: Response, signal: AbortSignal) => Promise<void>;

export interface LiveHandlers {
  /** What belongs to one request of a signed-in person. */
  openSession: (req: ServerRequest, res: Response) => LiveSession;
  /** What the person has to be asked. */
  ask: Handler;
  /** Keeps the answer. */
  answer: Handler;
  /** Takes back what they have allowed, also while live artifacts are switched off. */
  withdraw: Handler;
  /** Makes the calls of a page, and answers line by line. */
  run: Handler;
}

export interface LiveHandlerDeps {
  createOAuthCredentialsChanging: (req: ServerRequest) => Connect['onOAuthCredentialsChanging'];
  createUpstreamTokenProvider: (
    req: ServerRequest,
    /** A run answers through its own stream, and may have none. */
    res: Response | undefined,
    user: IUser,
  ) => Connect['upstreamTokenProvider'];
  service: LiveService;
  recordAuditEntry: RecordAuditEntry;
  recordItemUsage?: UsageWriter;
  usageKey?: string;
  logger: { error: (...args: unknown[]) => void };
}

const STATUSES: Partial<Record<ArtifactFailed['error']['code'], number>> = {
  forbidden: 403,
  not_found: 404,
  live_changed: 409,
  live_disabled: 403,
  version_not_found: 404,
};

function sendFailure(res: Response, error: TArtifactError['error']): void {
  res.status(STATUSES[error.code] ?? 400).json({ error } satisfies TArtifactError);
}

/** REST boundary of live artifacts: reads the request, calls the service, maps the result. */
export function createLiveHandlers({
  logger,
  service,
  usageKey,
  recordItemUsage,
  recordAuditEntry,
  createUpstreamTokenProvider,
  createOAuthCredentialsChanging,
}: LiveHandlerDeps): LiveHandlers {
  const logPrefix = '[exhibit]';
  const announce = createAdminAuditEmitter({
    logPrefix,
    recordAuditEntry,
    failClosed: isAuditFailClosed(),
  });
  /** Taking something back must work whatever the log does. */
  const note = createAdminAuditEmitter({ logPrefix, recordAuditEntry });

  function open(req: ServerRequest, res: Response): LiveSession {
    const { user: person, config } = req;
    if (!person || !config) {
      throw new Error('[exhibit] Request has no user or configuration');
    }
    const { id, role, tenantId, idOnTheSource } = person;
    return {
      config,
      person,
      user: { id, role: role ?? '', tenantId, idOnTheSource: idOnTheSource ?? null },
      connect: {
        onOAuthCredentialsChanging: createOAuthCredentialsChanging(req),
        upstreamTokenProvider: createUpstreamTokenProvider(req, res, person),
        turnUsage: createTurnUsage({
          enabled: config.interfaceConfig?.usageStats,
          retentionDays: config.interfaceConfig?.usageStatsRetentionDays,
          user: person,
          write: recordItemUsage,
          secret: usageKey,
        }),
      },
    };
  }

  const handle =
    (name: string, run: Work): Handler =>
    async (req, res) => {
      /** `no-transform` also keeps compression from holding back finished lines. */
      res.set('Cache-Control', 'no-store, no-transform');
      const { signal, dispose } = attachCancellation(req, res);
      try {
        await run(req, res, signal);
      } catch (error) {
        if (signal.aborted) {
          return;
        }
        logger.error(`[exhibit] ${name} failed`, getSafeErrorMetadata(error));
        if (!res.headersSent) {
          res.status(500).json({ error: { code: 'server_error' } } satisfies TArtifactError);
        } else if (!res.writableEnded) {
          res.end();
        }
      } finally {
        dispose();
      }
    };

  /** Undefined after it has answered that there is no such version. */
  function versionOf(req: LiveRequest, res: Response): { id: string; number: number } | undefined {
    const number = NUMBER.safeParse(req.params.number);
    if (!number.success) {
      sendFailure(res, { code: 'invalid_request' });
      return undefined;
    }
    return { id: req.params.id ?? '', number: number.data };
  }

  return {
    openSession: open,

    ask: handle('reading the calls of a live artifact', async (req, res, signal) => {
      const version = versionOf(req, res);
      if (!version) {
        return;
      }
      const outcome = await service.ask(open(req, res), version.id, version.number, signal);
      if (!outcome.ok) {
        sendFailure(res, outcome.error);
        return;
      }
      res.status(200).json(outcome.value);
    }),

    answer: handle('keeping consent to a live artifact', async (req, res, signal) => {
      const version = versionOf(req, res);
      if (!version) {
        return;
      }
      const parsed = answerSchema.safeParse(req.body);
      if (!parsed.success) {
        sendFailure(res, { code: 'invalid_request' });
        return;
      }
      const audit: LiveAudit = (event) => announce(req, event);
      const session = open(req, res);
      const outcome = await service.answer(session, version.id, version.number, parsed.data, {
        audit,
        signal,
      });
      if (!outcome.ok) {
        sendFailure(res, outcome.error);
        return;
      }
      res.status(200).json(outcome.value);
    }),

    withdraw: handle('withdrawing consent to a live artifact', async (req, res) => {
      const parsed = withdrawSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        sendFailure(res, { code: 'invalid_request' });
        return;
      }
      const session = open(req, res);
      const { user = session.user.id } = parsed.data;
      if (user !== session.user.id) {
        res.status(200).json({ withdrawn: false, isForeign: true } satisfies TLiveWithdrawal);
        return;
      }
      const audit: LiveAudit = (event) => note(req, event);
      res.status(200).json(await service.withdraw(session, req.params.id ?? '', audit));
    }),

    run: handle('calls of a live artifact', async (req, res, signal) => {
      const version = versionOf(req, res);
      if (!version) {
        return;
      }
      const parsed = runSchema.safeParse(req.body);
      if (!parsed.success) {
        sendFailure(res, { code: 'invalid_request' });
        return;
      }
      const session = open(req, res);
      const write = (line: TLiveLine) => {
        if (!signal.aborted && !res.writableEnded) {
          res.write(`${JSON.stringify(line)}\n`);
        }
      };
      const outcome = await service.run(session, version.id, version.number, parsed.data, {
        signal,
        begin: () => {
          res.status(200);
          res.set('Content-Type', 'application/x-ndjson; charset=utf-8');
          res.set('X-Content-Type-Options', 'nosniff');
          res.set('X-Accel-Buffering', 'no');
          write({ user: session.user.id });
        },
        emit: (index, answer) => write({ index, ...answer }),
      });
      if (!outcome.ok) {
        sendFailure(res, outcome.error);
      } else if (!res.writableEnded) {
        res.end();
      }
    }),
  };
}

type LimitedRequest = { config?: AppConfig; user?: { id?: string } };

/**
 * Requests of one person for live data, whatever becomes of them. Calls that reach a server have
 * limits of their own, which are lower than this if each request has several.
 */
export function createLiveLimiter(
  deps: Pick<LimiterDependencies, 'limiterCache' | 'removePorts'>,
): RateLimitRequestHandler {
  return createLimiter(deps, {
    namespace: 'artifact_live_request_limiter',
    window: 1,
    max: ({ config }: LimitedRequest) =>
      2 *
      exhibitsConfigSchema.shape.live.parse(config?.[EXHIBITS_CONFIG_KEY]?.live).mcp
        .callsPerMinuteTotal,
    key: (req: LimitedRequest) => req.user?.id,
    handler: async (_req, res) => {
      res.status(429).json({ error: { code: 'too_many_calls' } } satisfies TArtifactError);
    },
  });
}
