import { createHash, timingSafeEqual } from 'node:crypto';
import { logger, tenantStorage } from '@librechat/data-schemas';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { IUser } from '@librechat/data-schemas';
import type { RunSecrets, RunViolationReport, TurnGeneration } from './context';
import type { BackgroundResponseWorkerAdmission } from '../responses/worker';
import type { RunHandoverProtocol, RunHandoverRequest } from './handover';
import type { TurnDependencies } from './turn';
import type { TicketLedger } from './ledger';
import { openRunGrant, parseRunHandover, restoreRunRequest } from './handover';
import { getBackgroundResponseWorkerRecord } from '../responses/worker';
import { tenantContextMiddleware } from '~/middleware/tenant';
import { getRunTicketId, withRunTicket } from './context';
import { getSafeErrorMetadata } from '~/utils/errors';
import { createTicketLedger } from './ledger';
import { isTurn, restoreTurn } from './turn';
import { acceptPlugins } from './plugins';
import { refuseNotTaken } from './client';

/** The shortest service token accepted, in characters. */
export const SERVICE_TOKEN_MIN_LENGTH = 32;

/** Refuses tokens that are easy to guess or that a header cannot carry, before any is used. */
export function assertServiceTokens(tokens: readonly string[]): void {
  if (tokens.length === 0 || tokens.some((token) => token.length < SERVICE_TOKEN_MIN_LENGTH)) {
    throw new Error(`A service token needs at least ${SERVICE_TOKEN_MIN_LENGTH} characters`);
  }
  if (tokens.some((token) => !/^[\x21-\x7e]+$/.test(token))) {
    throw new Error('A service token may hold only visible ASCII characters');
  }
}

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

/**
 * Lets only the holder of a service token pass. Several may be valid at once, so that a token
 * can be replaced without a pause. Every one is compared, and always at the same length.
 */
export function requireServiceToken(tokens: readonly string[]): RequestHandler {
  assertServiceTokens(tokens);
  const accepted = tokens.map(digest);
  return (req, res, next) => {
    const header = req.headers.authorization ?? '';
    const given = digest(header.startsWith('Bearer ') ? header.slice(7) : '');
    let valid = false;
    for (const token of accepted) valid = timingSafeEqual(token, given) || valid;
    if (valid) return next();
    res.status(401).json({ error: { code: 'invalid_service_token', message: 'Unauthorized' } });
  };
}

/**
 * Checks for queued responses only. Whoever sent a run themselves passed these in the web
 * process, which has also counted it; the owner of a queued response has passed none yet.
 */
export function onlyQueued(checks: readonly RequestHandler[]): RequestHandler[] {
  return checks.map(
    (check): RequestHandler =>
      (req, res, next) =>
        getBackgroundResponseWorkerRecord(req) ? check(req, res, next) : next(),
  );
}

export interface RunIntakeDependencies {
  findUser: (userId: string) => Promise<IUser | null>;
  admitWorker: BackgroundResponseWorkerAdmission;
  turns: TurnDependencies;
  tickets?: Pick<TicketLedger, 'follow'>;
  /** What a run asks the web process to open or sign. Unset: before the settings were read. */
  secrets?: () => RunSecrets | undefined;
  /** Where violations are counted. Unset: before the settings were read. */
  report?: () => RunViolationReport | undefined;
}

/**
 * Receives a handed-over run and makes it a request its route can serve as if it had arrived
 * there: the same body and caller, in the caller's tenant. The web process has signed the caller
 * in; the user is read again here because the record names them and nothing more.
 */
export function createRunIntake({
  findUser,
  admitWorker,
  turns,
  tickets = createTicketLedger(),
  report,
  secrets,
}: RunIntakeDependencies): (protocol: RunHandoverProtocol) => RequestHandler {
  // Keep the generation through a lost first reply, even after a subsequent resume.
  const onTurn = (turn: TurnGeneration) => {
    const id = getRunTicketId();
    if (!id) return;
    void tickets.follow(id, turn).catch(() => {
      logger.warn('[agent host] The generation of a turn was not recorded');
    });
  };
  const refuse = (res: Response, status: number, code: string): void => {
    res.status(status).json({ error: { code, message: 'The agent run was not accepted.' } });
  };

  return (protocol) => async (req: Request, res: Response, next: NextFunction) => {
    const parsed = parseRunHandover(req.body);
    if (!parsed.ok) {
      const { code } = parsed.error;
      if (code === 'invalid_run_handover') return refuse(res, 400, code);
      /** During a deploy the next attempt may reach a process of the right version. */
      res.setHeader('Retry-After', '1');
      return refuse(res, 503, code);
    }
    const handover = parsed.value;
    if (handover.protocol !== protocol) return refuse(res, 400, 'invalid_run_handover');
    if (!acceptPlugins(req.headers)) return refuseNotTaken(res, protocol);
    const request = req as RunHandoverRequest;
    const { caller, worker, ticket, turn } = handover;
    restoreRunRequest(request, handover);
    const lent = {
      grant: openRunGrant(handover.grant),
      secrets: secrets?.(),
      report: report?.(),
      readers: handover.readers,
      onTurn,
    };
    try {
      if (worker) {
        return await withRunTicket(ticket, () => admitWorker(req, res, next, worker), lent);
      }
      if (!caller) return refuse(res, 400, 'invalid_run_handover');
      const { userId, tenantId, token } = caller;
      const found = await tenantStorage.run({ tenantId, userId }, async () => findUser(userId));
      if (!found) return refuse(res, 401, 'run_user_unavailable');
      /** Loaded users are cached and shared; what belongs to this run stays on its own copy. */
      const user: NonNullable<RunHandoverRequest['user']> = Object.assign({}, found, {
        id: userId,
        ...(token ? { federatedTokens: token } : {}),
      });
      request.user = user;
      if (tenantId) request.tenantId = tenantId;
      withRunTicket(
        ticket,
        () => {
          if (turn && isTurn(protocol)) restoreTurn(request, turn, turns, protocol, userId);
          tenantContextMiddleware(request, res, next);
        },
        lent,
      );
    } catch (error) {
      logger.error('[agent host] A run could not be admitted', getSafeErrorMetadata(error));
      refuse(res, 503, 'run_admission_unavailable');
    }
  };
}
