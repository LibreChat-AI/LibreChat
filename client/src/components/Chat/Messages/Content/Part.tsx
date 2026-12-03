import { memo } from 'react';
import { Part as ChatPart, extendPartRenderers } from '@librechat/chat/components';
import { ContentTypes } from 'librechat-data-provider';
import type { StoredContentPart, TAttachment } from 'librechat-data-provider';
import type { PartRenderers } from '@librechat/chat/components';
/** Registers the key dialog and recovery actions an error part draws through the host. */
import '~/components/Messages/Content/Error/register';
import useAskAnswerMode from '~/hooks/Input/useAskAnswerMode';
import { useChatApprovalHost } from './ApprovalContext';
import { setAppApprovalHooks } from './Parts/slots';
import ElicitationForm from './ElicitationForm';
import './toolCallSlots';

/** A paused question or tool call resumes through the chat's approval host, and a question can
 *  move into this app's composer. */
setAppApprovalHooks({
  useApprovalResumeHost: useChatApprovalHost,
  useAskAnswerMode,
});

/** The chat package's renderers, plus the MCP URL-authorization card only this app draws. */
export const renderers: PartRenderers = extendPartRenderers({
  parts: {
    [ContentTypes.ELICITATION]: ({ part }) =>
      part.elicitation ? <ElicitationForm {...part.elicitation} /> : null,
  },
});

type PartProps = {
  part?: StoredContentPart;
  isLast?: boolean;
  isSubmitting: boolean;
  showCursor: boolean;
  isCreatedByUser: boolean;
  attachments?: TAttachment[];
  hideAttachments?: boolean;
  onToolExpand?: () => void;
};

/** One content part, drawn with the chat package's renderers. */
const Part = memo(function Part(props: PartProps) {
  return <ChatPart {...props} renderers={renderers} />;
});
Part.displayName = 'Part';

export default Part;
