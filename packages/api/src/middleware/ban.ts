import { ErrorTypes } from 'librechat-data-provider';
import type { Request } from 'express';
import { getBackgroundResponseWorkerRecord } from '~/agents/responses/worker';
import { createErrorResponse } from '~/agents/openai/service';
import { isTriggered } from '~/agents/chat/origin';
import { removePorts } from '~/utils/ports';

/**
 * The address an IP ban is stored and looked up under, without the port some proxies add: the
 * next connection comes from another port. Express keeps `ip` read-only on the request, so the
 * value is passed on. Only verified internal requests exempt shared transport addresses.
 */
export function getBanIp(req: Pick<Request, 'ip'>): string | undefined {
  return isTriggered(req) || getBackgroundResponseWorkerRecord(req) != null
    ? undefined
    : removePorts(req);
}

/** Where the agent APIs are mounted, whose clients read a refusal from `error`. */
const AGENT_API = /^\/api\/agents\/v1(?:\/|$)/i;

/** The body of a ban's 403, in the shape the caller of the route reads. */
export function getBanBody(req: Pick<Request, 'baseUrl'>, message: string): object {
  return AGENT_API.test(req.baseUrl)
    ? createErrorResponse(message, 'invalid_request_error', ErrorTypes.AUTH_BANNED)
    : { message };
}

interface ViolationRequest {
  user?: { id?: string; _id?: { toString(): string } };
}

/**
 * The user a violation counts against, or undefined when it counts against nobody. The trigger
 * host retries a refused run on its own, so its refusals say nothing about how the owner behaves.
 * Only its verified token makes a request one of these: no header or body field does.
 */
export function getViolationUser(req: ViolationRequest): string | undefined {
  return isTriggered(req) ? undefined : (req.user?.id ?? req.user?._id?.toString());
}
