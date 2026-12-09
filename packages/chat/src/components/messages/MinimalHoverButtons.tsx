import { useState } from 'react';
import { Copy, Check, Trash2 } from 'lucide';
import { Button, MorphIcon, useLocalize, TooltipAnchor } from '@librechat/client';
import type { TMessage, SearchResultData } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { MarkdownVariant } from '../../react/messages/host';
import { MessageUsageSlot, useMessagesHost } from '../../react/messages/host';
import { useCopyLifecycle } from '../../react/messages/copy';

type THoverButtons = {
  message: TMessage;
  searchResults?: { [key: string]: SearchResultData };
  /** The renderer this row's message was displayed with, when it is not the authorship default. */
  variant?: MarkdownVariant;
  agentThread?: boolean;
};

export default function MinimalHoverButtons({
  message,
  searchResults,
  variant,
  agentThread,
}: THoverButtons): ReactNode {
  const localize = useLocalize();
  const { useMessageCopy } = useMessagesHost();
  const [isCopied, setIsCopied] = useState(false);
  const { copyToClipboard: copy, canCopy } = useMessageCopy({ message, searchResults, variant });
  const copyToClipboard = useCopyLifecycle(message, copy);

  return (
    <div className="text-text-tertiary visible mt-1 flex justify-center gap-1 self-end lg:justify-start">
      <TooltipAnchor
        description={
          isCopied ? localize('com_ui_copied_to_clipboard') : localize('com_ui_copy_to_clipboard')
        }
        render={
          <Button
            variant="message-hover-reveal"
            aria-label={
              isCopied
                ? localize('com_ui_copied_to_clipboard')
                : localize('com_ui_copy_to_clipboard')
            }
            disabled={!canCopy}
            onClick={() => copyToClipboard(setIsCopied)}
          >
            <MorphIcon icon={isCopied ? Check : Copy} size="1.1875rem" />
          </Button>
        }
      />
      {agentThread && (
        <TooltipAnchor
          description={localize('com_ui_delete_message_agent_thread')}
          render={
            <Button
              variant="message-hover-reveal"
              aria-disabled="true"
              aria-label={localize('com_ui_delete_message')}
              aria-description={localize('com_ui_delete_message_agent_thread')}
            >
              <MorphIcon icon={Trash2} size="1.125rem" />
            </Button>
          }
        />
      )}
      {!message.isCreatedByUser && <MessageUsageSlot message={message} />}
    </div>
  );
}
