import { useAtomValue } from 'jotai';
import { cn, useLocalize } from '@librechat/client';
import type { ReactElement } from 'react';
import { ErrorBox, ERROR_CONNECTION_TEXT } from '../errors/ErrorMessage';
import { useComposerRestoreHost } from '../../react/steer/restore';
import { getReasoningStateKey } from '../../react/composer';
import { useChatContext } from '../../react/chat/context';
import { useMessagePartsHost } from '../../react/host';
import { heldSendFamily } from '../../react/held';
import PluginNotice from '../errors/PluginNotice';
import { getMessageRowWidthClass } from './width';
import { useOnline } from '../../react/errors';
import { ErrorBody } from '../errors/parts';
import ErrorText from '../errors/ErrorText';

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
  const online = useOnline();
  const { renderErrorActions } = useMessagePartsHost();
  const { submit } = useComposerRestoreHost();
  const { ask, regenerate, isSubmitting } = useChatContext();
  const held = useAtomValue(heldSendFamily(getReasoningStateKey(conversationId, index)));
  if (held == null || held.retry.kind === 'edit') {
    return null;
  }
  const { retry } = held;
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
  const connectionCopy = localize(online ? 'com_ui_error_connection' : 'com_ui_error_offline');

  return (
    <div
      className={cn('mx-auto min-w-0 px-4 pb-4', getMessageRowWidthClass({ fullWidth }), className)}
    >
      {held.refusal != null ? (
        <PluginNotice
          refusal={held.refusal}
          disabled={isSubmitting}
          onRetry={() => again()}
          onSkip={() => again(true)}
          outcome={outcome()}
        />
      ) : (
        <ErrorBox>
          <ErrorBody>
            {held.plain || held.error === ERROR_CONNECTION_TEXT ? (
              <p className="text-text-primary">{held.plain ? held.error : connectionCopy}</p>
            ) : (
              <ErrorText text={held.error} />
            )}
            <p className="text-text-secondary text-xs">{outcome()}</p>
            {!held.plain &&
              held.error !== ERROR_CONNECTION_TEXT &&
              renderErrorActions?.({ text: held.error, failedTurn: held.failedTurn })}
          </ErrorBody>
        </ErrorBox>
      )}
    </div>
  );
}
