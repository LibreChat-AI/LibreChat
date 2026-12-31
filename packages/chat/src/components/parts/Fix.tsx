import { createContext, useContext } from 'react';
import { ContentTypes } from 'librechat-data-provider';
import type { StoredContentPart } from 'librechat-data-provider';
import type { Context, ReactElement } from 'react';
import { useMessagePartsHost } from '../../react/host';

type Offer = {
  conversationId: string;
  messageId: string;
  callId: string;
  action: ReactElement;
};

/** Supplied only around the chat with a writable field. A call id is local to one reply. */
export const FixContext: Context<Offer | null> = createContext<Offer | null>(null);

export function Fix({
  callId,
  parts,
}: {
  callId?: string;
  parts?: readonly (StoredContentPart | undefined)[];
}): ReactElement | null {
  const offer = useContext(FixContext);
  const message = useMessagePartsHost().useMessage();
  if (
    !offer ||
    message.isSubmitting ||
    message.messageId !== offer.messageId ||
    message.conversationId !== offer.conversationId
  )
    return null;
  if (
    callId === offer.callId ||
    parts?.some(
      (part) => part?.type === ContentTypes.TOOL_CALL && part.tool_call?.id === offer.callId,
    )
  )
    return offer.action;
  return null;
}
