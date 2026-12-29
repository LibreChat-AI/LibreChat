import { useAtomValue } from 'jotai';
import { cn, useLocalize } from '@librechat/client';
import type { TMessage } from 'librechat-data-provider';
import type { ReactElement, ReactNode } from 'react';
import type { HeldReason } from '../../core/turns/refused';
import { ErrorBox, ERROR_CONNECTION_TEXT } from '../errors/ErrorMessage';
import { ErrorAction, ErrorActions, ErrorBody } from '../errors/parts';
import { useComposerRestoreHost } from '../../react/steer/restore';
import { getReasoningStateKey } from '../../react/composer';
import { useChatContext } from '../../react/chat/context';
import { useMessagePartsHost } from '../../react/host';
import { heldSendFamily } from '../../react/held';
import PluginNotice from '../errors/PluginNotice';
import { getMessageRowWidthClass } from './width';
import { useOnline } from '../../react/errors';
import ErrorText from '../errors/ErrorText';

/** Renders a plugin refusal or a pre-start error inside the shared transcript error card. */
export function HeldNotice({
  held,
  outcome,
  onRetry,
  onSkip,
  failedTurn,
  retryError = false,
  disabled = false,
}: {
  held: HeldReason;
  outcome: string;
  onRetry?: () => void;
  onSkip?: () => void;
  failedTurn?: TMessage;
  retryError?: boolean;
  disabled?: boolean;
}): ReactNode {
  const localize = useLocalize();
  const online = useOnline();
  const { renderErrorActions } = useMessagePartsHost();
  if (held.refusal != null) {
    return (
      <PluginNotice
        refusal={held.refusal}
        disabled={disabled}
        onRetry={onRetry}
        onSkip={onSkip}
        outcome={outcome}
      />
    );
  }
  const connectionCopy = localize(online ? 'com_ui_error_connection' : 'com_ui_error_offline');
  return (
    <ErrorBox>
      <ErrorBody>
        {held.plain || held.error === ERROR_CONNECTION_TEXT ? (
          <p className="text-text-primary">{held.plain ? held.error : connectionCopy}</p>
        ) : (
          <ErrorText text={held.error} />
        )}
        <p className="text-text-secondary text-xs">{outcome}</p>
        {failedTurn != null &&
          !held.plain &&
          held.error !== ERROR_CONNECTION_TEXT &&
          renderErrorActions?.({ text: held.error, failedTurn })}
        {retryError && onRetry != null && (
          <ErrorActions>
            <ErrorAction variant="outline" onClick={onRetry} disabled={disabled}>
              {localize('com_ui_try_again')}
            </ErrorAction>
          </ErrorActions>
        )}
      </ErrorBody>
    </ErrorBox>
  );
}

/**
 * The message or the new answer a plugin or start check kept back, at the end of the chat until
 * the next message goes out. An edited message says so in its own editor instead.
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

  return (
    <div
      className={cn('mx-auto min-w-0 px-4 pb-4', getMessageRowWidthClass({ fullWidth }), className)}
    >
      <HeldNotice
        held={held}
        disabled={isSubmitting}
        onRetry={() => again()}
        onSkip={() => again(true)}
        failedTurn={retry.kind === 'send' ? held.failedTurn : undefined}
        retryError={retry.kind !== 'send'}
        outcome={outcome()}
      />
    </div>
  );
}
