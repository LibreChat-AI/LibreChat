import { randomUUID } from 'node:crypto';
import type { Request, RequestHandler, Response } from 'express';
import type { RunHandoverProtocol, RunHandoverRequest } from './handover';
import type { WorkerClaims } from '../responses/worker';
import type { RunHostTarget } from './client';
import { rejectPrivateTextAdmission } from '~/protection/private/submission';
import { createRunHandover } from './handover';
import { isTurn, readSignIn } from './turn';
import { mintRunTicket } from './ticket';
import { sendRun } from './client';

export interface RunIngressDependencies {
  /** Signs the ticket of each run. */
  signingSecret: () => string;
}

export interface RunIngress {
  /** Sets where runs execute, from the deployment's own configuration. Unset: in this process. */
  configure: (target: RunHostTarget | undefined) => void;
  /** Placed in a route where its execution begins: the rest of the route runs there. */
  handOver: (protocol: RunHandoverProtocol) => RequestHandler;
  /** Hands over a queued response whose worker token was checked; `false` when it runs here. */
  handOverWorker: (req: Request, res: Response, claims: WorkerClaims) => Promise<boolean>;
}

/**
 * The one place where a run leaves the request that asked for it. In one process it is the next
 * step of the same route, with nothing read, copied or awaited in between.
 */
export function createRunIngress({ signingSecret }: RunIngressDependencies): RunIngress {
  let target: RunHostTarget | undefined;

  return {
    configure: (value) => {
      target = value;
    },
    handOver: (protocol) => (req, res, next) => {
      /** The chat route starts runs with POST only; it answers anything else itself. */
      if (protocol === 'chat' && req.method !== 'POST') return next();
      /** A response asked for in the background is only stored and queued here. */
      if (!target || (protocol === 'responses' && req.body?.background === true)) return next();
      try {
        const request = req as RunHandoverRequest;
        const requestId = request.requestId ?? randomUUID();
        const userId = request.user?.id ?? '';
        const tenantId = request.tenantId ?? request.user?.tenantId;
        const ticket = mintRunTicket(
          {
            runId: requestId,
            userId,
            ...(tenantId ? { tenantId } : {}),
            ...(isTurn(protocol) ? readSignIn(request) : {}),
          },
          signingSecret(),
        );
        const handover = createRunHandover(request, { protocol, requestId, ticket });
        /** The run decides about its private text there. Whoever asks here is refused, not kept waiting. */
        rejectPrivateTextAdmission(request);
        sendRun(target, handover, res).catch(next);
      } catch (error) {
        next(error);
      }
    },
    handOverWorker: async (req, res, claims) => {
      if (!target) return false;
      const request = req as RunHandoverRequest;
      const ticket = mintRunTicket(
        {
          runId: claims.responseId,
          userId: claims.userId,
          ...(claims.tenantId ? { tenantId: claims.tenantId } : {}),
        },
        signingSecret(),
      );
      const requestId = request.requestId ?? randomUUID();
      const handover = createRunHandover(request, {
        protocol: 'responses',
        requestId,
        ticket,
        worker: claims,
      });
      await sendRun(target, handover, res);
      return true;
    },
  };
}
