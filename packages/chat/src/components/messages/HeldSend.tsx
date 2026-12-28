import { useAtomValue } from 'jotai';
import { cn, useLocalize } from '@librechat/client';
import type { ReactElement } from 'react';
import { useComposerRestoreHost } from '../../react/steer/restore';
import { getReasoningStateKey } from '../../react/composer';
import { useChatContext } from '../../react/chat/context';
import { heldSendFamily } from '../../react/held';
import PluginNotice from '../errors/PluginNotice';
import { getMessageRowWidthClass } from './width';

/**
 * The message or the new answer a plugin kept back, at the end of the chat until the next message
 * goes out. An edited message says so in its own editor instead.
 */
export default function HeldSend({
  conversationId,
  index = 0,
  fullWidth = false,
  className,
}: {
  conversationId?: string | null;
  index?: number;
  fullWidth?: boolean;
  className?: string;
}): ReactElement | null {
  const localize = useLocalize();
  const { submit } = useComposerRestoreHost();
  const { ask, regenerate, isSubmitting } = useChatContext();
  const held = useAtomValue(heldSendFamily(getReasoningStateKey(conversationId, index)));
  if (held == null || held.retry.kind === 'edit') {
    return null;
  }
  const { refusal, retry } = held;
  const again = (sendUnchecked?: boolean) => {
    if (retry.kind === 'regenerate') {
      regenerate(retry.target, { addedConvo: retry.addedConvo, sendUnchecked });
      return;
    }
    if (retry.kind === 'area') {
      const { draft, imageEdit, parentMessageId } = retry;
      ask(
        { text: draft.text, parentMessageId },
        {
          sendUnchecked,
          overrideImageEdit: imageEdit,
          overrideFiles: draft.files ?? [],
          overrideQuotes: draft.quotes ?? [],
          overrideManualSkills: draft.manualSkills ?? [],
          overrideReasoning: draft.reasoningOverride ?? null,
        },
      );
      return;
    }
    submit({ sendUnchecked });
  };
  const outcome = () => {
    if (retry.kind === 'regenerate') {
      return localize('com_ui_plugin_answer_stays');
    }
    return retry.kind === 'area'
      ? localize('com_ui_plugin_area_kept', { 0: retry.draft.text })
      : localize('com_ui_plugin_text_back');
  };

  return (
    <div
      className={cn('mx-auto min-w-0 px-4 pb-4', getMessageRowWidthClass({ fullWidth }), className)}
    >
      <PluginNotice
        refusal={refusal}
        disabled={isSubmitting}
        onRetry={() => again()}
        onSkip={() => again(true)}
        outcome={outcome()}
      />
    </div>
  );
}
