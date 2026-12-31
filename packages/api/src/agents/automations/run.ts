import type { ServerRequest } from '~/types';
import type { RunFacts } from './call';
import { hasOtherReaders, readChatTurnState } from '~/agents/chat/state';
import { isChannelMessage, readScheduleId } from '~/agents/chat/origin';
import { hasChannelName } from '~/agents/responses/person';

function readKept({ body }: ServerRequest): boolean | undefined {
  if (body?.isTemporary === true) return false;
  /** An API request that asks for its chat to be stored saves it only as it ends. */
  return body != null && 'store' in body && body.store === true ? true : undefined;
}

/** Reads what the tools need of a request, so that a call can leave the process without it. */
export function readRunFacts(req: ServerRequest): RunFacts {
  const timezone = req.body?.timezone;
  return {
    timezone: typeof timezone === 'string' ? timezone : undefined,
    scheduleId: readScheduleId(req),
    isKept: readKept(req),
    /** Only a turn of the chat route has a stream of its own. */
    ...(readChatTurnState(req).streamId != null && { savesChat: true }),
    isShared: hasOtherReaders(req),
    inChannel: isChannelMessage(req) || hasChannelName(req),
  };
}
