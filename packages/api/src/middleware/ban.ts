import type { Request } from 'express';
import { getBackgroundResponseWorkerRecord } from '~/agents/responses/worker';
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
