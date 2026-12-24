import type { TLiveCall, TLiveCode } from 'librechat-data-provider';
import type { ArtifactFailed } from '../service';

/** Names of tools that one message lists. */
const MAX_LISTED = 20;

export type Refusal =
  | TLiveCode
  /** The agent has no tool of this server. */
  | 'not_own'
  /** The approval rules want a person to be asked at each call, or never allow it. */
  | 'asks_first'
  /** `usable`: what a page could call instead. `isOwn`: the tool exists, and a page may not use it. */
  | { usable: string[]; isOwn: boolean };

function listUsable(usable: readonly string[]): string {
  if (usable.length === 0) {
    return 'A page can use none of its tools, because they are said to change something, or are not allowed for pages.';
  }
  const omitted = usable.length - MAX_LISTED;
  const names = usable.slice(0, MAX_LISTED).map((name) => `"${name}"`);
  return `A page can use: ${names.join(', ')}${omitted > 0 ? ` and ${omitted} more` : ''}.`;
}

function reasonOf({ server, tool }: TLiveCall, refusal: Refusal, isAgent: boolean): string {
  if (typeof refusal === 'object') {
    const { usable, isOwn } = refusal;
    const holder = isAgent ? 'you have no tool' : 'there is no tool';
    const reason = isOwn
      ? `"${tool}" may change something or is not allowed for pages.`
      : `${holder} "${tool}" on "${server}".`;
    return `${reason} ${listUsable(usable)}`;
  }
  switch (refusal) {
    case 'not_own':
      return `you have no tool of a server "${server}". A page can only use tools that you have yourself.`;
    case 'asks_first':
      return `"${tool}" needs an approval at each call, which a page cannot get.`;
    case 'needs_connection':
      return `the person has to connect to "${server}" first. Ask them to do that.`;
    case 'sign_in':
      return `"${server}" needs the company sign-in of the person, and there is none here. They have to sign in to LibreChat with their company account.`;
    case 'busy':
    case 'failed':
    case 'timeout':
      return `"${server}" could not be asked now. Nothing is known to be wrong with this call. Send it again later, or save without live.`;
    default:
      return `"${server}" is not available to the person, or not to pages.`;
  }
}

/** What the author of a call is told when it cannot be declared. */
export const explainCall = (
  name: string,
  call: TLiveCall,
  refusal: Refusal,
  isAgent: boolean,
): string => `live.calls.${name}: ${reasonOf(call, refusal, isAgent)}`;

/** For a call that is there already. Whether its server may be used with others is not known. */
export const explainUnknown = (name: string, server: string): string =>
  `live.calls.${name}: "${server}" is not available to the person, so nobody can tell whether it may be used together with other servers. Leave this call out, or make a page of its own.`;

export const refuseCalls = (messages: readonly string[]): ArtifactFailed => ({
  ok: false,
  error: {
    code: 'invalid_live',
    errors: messages.map((message) => ({ code: 'invalid_call', message })),
  },
});
