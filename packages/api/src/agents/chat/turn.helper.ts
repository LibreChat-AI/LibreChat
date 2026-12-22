import type { ChatTurnFacts, ChatTurnEventBinding } from './origin';
import type { ChatTurnState } from './state';
import { isTriggered, isManualFire, readChatTurnOrigin, captureChatTurnOrigin } from './origin';
import { updateChatTurnState } from './state';

/** What a test says of the turn a request serves. */
export interface TurnFacts extends ChatTurnState, Pick<ChatTurnFacts, 'body' | 'schedule'> {
  /** The trigger host sent the request. */
  triggered?: boolean;
  /** The run belongs to an occurrence of a schedule, for a test that does not care which. */
  scheduled?: boolean;
  /** The owner started that occurrence by hand. */
  manual?: boolean;
  eventBinding?: Partial<ChatTurnEventBinding>;
}

const occurrence = { scheduleId: 'schedule-1', scheduledFor: '2026-01-01T00:00:00.000Z' };
const binding = { bindingId: 'binding-1', parentConversationId: 'parent-conversation' };

/**
 * Puts on a request what the ingress steps would have, and keeps what an earlier call put
 * there. The facts are not checked: a test of a checking step calls that step instead.
 */
export function setTurn<T extends object>(req: T, facts: TurnFacts): T {
  const { triggered, scheduled, manual, schedule, eventBinding, body, ...state } = facts;
  if (Object.keys(state).length > 0) updateChatTurnState(req, state);
  const said = [triggered, scheduled, manual, schedule, eventBinding, body];
  if (said.every((fact) => fact === undefined)) return req;

  const before = readChatTurnOrigin(req);
  const belongs = scheduled ?? (schedule != null || before?.schedule != null);
  captureChatTurnOrigin(req, {
    body: body ?? before?.delivery,
    triggered: triggered ?? isTriggered(req),
    ...(belongs && {
      schedule: {
        ...occurrence,
        ...before?.schedule,
        manual: manual ?? isManualFire(req),
        ...schedule,
      },
    }),
    ...((eventBinding ?? before?.eventBinding) && {
      eventBinding: { ...binding, ...before?.eventBinding, ...eventBinding },
    }),
  });
  return req;
}

/**
 * The same, to spread into a request a test writes out. One that also spreads another request
 * names it in `from`, whose own origin and state are then kept.
 */
export function asTurn(facts: TurnFacts, from: object = {}): object {
  const held = {};
  for (const key of Object.getOwnPropertySymbols(from)) {
    Object.assign(held, { [key]: Reflect.get(from, key) });
  }
  return setTurn(held, facts);
}
