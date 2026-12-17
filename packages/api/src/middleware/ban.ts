import type { Request } from 'express';
import { getBackgroundResponseWorkerRecord } from '~/agents/responses/worker';
import { isTriggered } from '~/agents/chat/origin';

/** Only verified internal requests exempt shared transport addresses from IP bans. */
export function getBanIp(
  req: Pick<Request, 'ip'> & { _isAgentTrigger?: boolean },
): string | undefined {
  return isTriggered(req) || getBackgroundResponseWorkerRecord(req) != null ? undefined : req.ip;
}
