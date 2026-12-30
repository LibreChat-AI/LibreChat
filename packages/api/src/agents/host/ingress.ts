import { randomUUID } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import type { RequestHandler, Response } from 'express';
import type { RunHandover, RunHandoverProtocol, RunHandoverRequest } from './handover';
import type { BackgroundResponseWorkerAuthDependencies } from '../responses/worker';
import type { RunBalanceTerms, RunSignIn, RunTicketClaims } from './ticket';
import type { EventRow, RunGrant, TurnGeneration } from './context';
import type { MessageReaders } from '../hooks/source';
import type { ApprovalJobs } from './approvals';
import type { RunHostTarget } from './client';
import type { TicketLedger } from './ledger';
import { rejectPrivateTextAdmission } from '~/protection/private/submission';
import { createRunHandover, packRunGrant } from './handover';
import { refuseQueuedSession } from '../queuedSession';
import { digestToken, mintRunTicket } from './ticket';
import { getSafeErrorMetadata } from '~/utils/errors';
import { createApprovalReader } from './approvals';
import { readTurnGeneration } from './generation';
import { createTicketLedger } from './ledger';
import { getBanIp } from '~/middleware/ban';
import { sendRun } from './client';
import { isTurn } from './turn';

/** Whose run it is. A queued response names its user only by id. */
export interface RunOwner {
  userId: string;
  tenantId?: string;
  user?: RunHandoverRequest['user'];
}

/** What a run starts with. `balance` goes into its ticket and the rest is handed over. */
export interface RunStart extends RunGrant {
  balance?: RunBalanceTerms;
}

export interface RunIngressDependencies {
  /** Signs the ticket of each run. */
  signingSecret: () => string;
  /** Whose tokens a chat turn may use. */
  readTurnSignIn: (req: RunHandoverRequest) => Promise<RunSignIn | undefined>;
  /** What a run of this user needs from the start, and only this process can open or derive. */
  readGrant: (owner: RunOwner) => Promise<RunStart>;
  /** Tells which event run a chat turn belongs to. */
  readEventRow?: (req: RunHandoverRequest) => Promise<EventRow | undefined>;
  /** The plugins that have to read messages, which the process that runs them must have too. */
  listReaders?: () => MessageReaders | undefined;
  /** The paused turns, which tell what their person approved for later calls. */
  jobs?: ApprovalJobs;
  /** Told what became of a run, which may ask for stored credentials until it has ended. */
  tickets?: Pick<TicketLedger, 'end' | 'follow'>;
}

export interface RunIngress {
  /** Sets where runs execute, from the deployment's own configuration. Unset: in this process. */
  configure: (target: RunHostTarget | undefined) => void;
  /** Placed in a route where its execution begins: the rest of the route runs there. */
  handOver: (
    protocol: RunHandoverProtocol,
    readFixed?: Parameters<typeof createApprovalReader>[1],
  ) => RequestHandler;
  /** Hands over a queued response whose worker token was checked; `false` when it runs here. */
  handOverWorker: NonNullable<BackgroundResponseWorkerAuthDependencies['handOver']>;
}

/**
 * Where this caller's tokens come from, for the web process to look up when the run asks. Only
 * people who sign in through OpenID have any.
 */
function readRunSignIn(req: RunHandoverRequest): RunSignIn | undefined {
  const token = req.user?.federatedTokens?.access_token;
  if (token) return { kind: 'caller', digest: digestToken(token) };
  if (!req.apiKeyId || req.user?.provider !== 'openid') return;
  return req.apiKeyBound ? { kind: 'key', keyId: req.apiKeyId } : { kind: 'apiKey' };
}

/**
 * The one place where a run leaves the request that asked for it. In one process it is the next
 * step of the same route, with nothing read, copied or awaited in between.
 */
export function createRunIngress({
  signingSecret,
  readTurnSignIn,
  readGrant,
  readEventRow,
  listReaders,
  jobs,
  tickets = createTicketLedger(),
}: RunIngressDependencies): RunIngress {
  const readQueued = jobs && createApprovalReader(jobs);
  let target: RunHostTarget | undefined;

  /**
   * Hands a run over under a ticket of its own, which ends with the answer. A chat turn and a
   * queued response are answered as soon as they have begun: there the generation the answer
   * names and the stored response say when it has ended. A turn that began none has ended.
   */
  async function send(
    to: RunHostTarget,
    req: RunHandoverRequest,
    res: Response,
    input: Pick<RunHandover, 'protocol' | 'worker' | 'grant'>,
    claims: RunTicketClaims & { requestId: string },
  ): Promise<void> {
    const { requestId, ...run } = claims;
    const { ticket, ticketId } = mintRunTicket(run, signingSecret());
    const record = (written: Promise<void>): Promise<void> =>
      written.catch((error) => {
        logger.warn('[agent host] The end of a run was not noted', getSafeErrorMetadata(error));
      });
    const hasTokens = run.signIn?.kind === 'person' ? true : undefined;
    const readers = listReaders?.();
    const handover = createRunHandover(req, { ...input, requestId, ticket, hasTokens, readers });
    /** The run decides about its private text there. Whoever asks here is refused, not kept waiting. */
    rejectPrivateTextAdmission(req);
    if (run.queued) return sendRun(to, handover, res);
    let begun: TurnGeneration | undefined;
    let answered = false;
    try {
      await sendRun(to, handover, res, (headers) => {
        answered = true;
        begun = run.turn && readTurnGeneration(headers);
        if (begun) void record(tickets.follow(ticketId, begun));
      });
    } finally {
      /** A turn whose answer never came may be running. Its own questions name its generation. */
      const mayRun = begun || (run.turn && !answered);
      if (!mayRun) await record(tickets.end(ticketId));
    }
  }

  async function start(
    to: RunHostTarget,
    protocol: RunHandoverProtocol,
    request: RunHandoverRequest,
    res: Response,
    readApproved?: ReturnType<typeof createApprovalReader>,
  ): Promise<void> {
    const { user, authStrategy } = request;
    const turn = isTurn(protocol);
    const requestId = request.requestId ?? randomUUID();
    const tenantId = request.tenantId ?? user?.tenantId;
    const userId = user?.id ?? '';
    let signIn = readRunSignIn(request);
    const granted = readGrant({ userId, tenantId, user });
    /** Awaited below, where its failure is reported. */
    granted.catch(() => undefined);
    if (turn && signIn?.kind !== 'apiKey' && signIn?.kind !== 'key') {
      try {
        signIn = await readTurnSignIn(request);
      } catch (error) {
        logger.warn('[agent host] A turn was not handed over', getSafeErrorMetadata(error));
        rejectPrivateTextAdmission(request);
        return refuseQueuedSession(res);
      }
    }
    const approved = turn ? await readApproved?.(request) : undefined;
    const event = turn ? await readEventRow?.(request) : undefined;
    const { balance, ...grant } = await granted;
    const ip = getBanIp(request);
    const claims = {
      requestId,
      runId: requestId,
      userId,
      ...(tenantId ? { tenantId } : {}),
      ...(authStrategy ? { authStrategy } : {}),
      ...(ip ? { ip } : {}),
      ...(signIn ? { signIn } : {}),
      ...(turn ? { turn } : {}),
      ...(event ? { event } : {}),
      ...(balance ? { balance } : {}),
      ...(approved ? { approved } : {}),
    };
    return send(to, request, res, { protocol, grant: packRunGrant(grant) }, claims);
  }

  return {
    configure: (value) => {
      target = value;
    },
    handOver: (protocol, readFixed) => {
      const readApproved = jobs && createApprovalReader(jobs, readFixed);
      return (req, res, next) => {
        /** The chat route starts runs with POST only; it answers anything else itself. */
        if (protocol === 'chat' && req.method !== 'POST') return next();
        /** A response asked for in the background is only stored and queued here. */
        if (!target || (protocol === 'responses' && req.body?.background === true)) return next();
        start(target, protocol, req as RunHandoverRequest, res, readApproved).catch(next);
      };
    },
    handOverWorker: async (req, res, claims, responses) => {
      if (!target) return false;
      const request = req as RunHandoverRequest;
      const { userId, tenantId, responseId: runId, sourceKeyId: keyId } = claims;
      const to = target;
      const [{ balance, ...grant }, approved] = await Promise.all([
        readGrant({ userId, tenantId }),
        readQueued?.(request, { claims, responses }),
      ]);
      await send(
        to,
        request,
        res,
        { protocol: 'responses', worker: claims, grant: packRunGrant(grant) },
        {
          requestId: request.requestId ?? randomUUID(),
          runId,
          userId,
          ...(tenantId ? { tenantId } : {}),
          signIn: { kind: 'key', keyId },
          queued: true,
          ...(balance ? { balance } : {}),
          ...(approved ? { approved } : {}),
        },
      );
      return true;
    },
  };
}
