import { ViolationTypes } from 'librechat-data-provider';

/**
 * What lies behind a failure, where the reader can do something about it. `sign_in`: the server no
 * longer knows who they are. `limit`: they used up what LibreChat allows them for now, such as
 * messages, replies at once or balance. A model provider's own limit is neither.
 */
export type ChatFailureCause = 'sign_in' | 'limit';

/** Reads the cause from the status the server answered with, or its own code for the failure. */
export function causeOf({
  status,
  code,
}: {
  status?: number;
  code?: string;
}): ChatFailureCause | undefined {
  if (status === 401) {
    return 'sign_in';
  }
  const limited =
    status === 429 ||
    code === ViolationTypes.MESSAGE_LIMIT ||
    code === ViolationTypes.CONCURRENT ||
    code === ViolationTypes.TOKEN_BALANCE;
  return limited ? 'limit' : undefined;
}

/** What the reader is told for a cause, in place of the general words for what failed. */
export const causeKeys: Record<ChatFailureCause, string> = {
  sign_in: 'com_ui_chat_signed_out',
  limit: 'com_ui_chat_limit_reached',
};
