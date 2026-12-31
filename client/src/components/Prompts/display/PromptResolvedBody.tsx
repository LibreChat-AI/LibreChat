import { ErrorCard, Spinner } from '@librechat/client';
import type { ReactNode } from 'react';
import { getPromptResolveErrorMessage } from '~/utils';
import { canRetryError } from '~/hooks/useLoadFailure';
import PromptTextCard from './PromptTextCard';
import { useLocalize } from '~/hooks';

interface PromptResolvedBodyProps {
  mainText: string;
  isLoading: boolean;
  error: unknown;
  /** Re-issues the resolve request. Omitted hides the retry button. */
  onRetry?: () => void;
  /** Replaces the Langfuse loading copy, for a native revision read. */
  loadingLabel?: string;
  /** Passed to the text card once the text loads, for example an expand button. */
  action?: ReactNode;
  /** Shows the error as plain text, not announced as an alert, when a Retry button beside it
   *  already makes the state clear. */
  quietError?: boolean;
}

/**
 * The loading / error / resolved-text block shared by `PromptDetails` and
 * `PromptForm`'s `ExternalPromptGroupView`, so a pending or failed Langfuse
 * resolve reads identically in both surfaces.
 */
const PromptResolvedBody = ({
  mainText,
  isLoading,
  error,
  onRetry,
  loadingLabel,
  action,
  quietError = false,
}: PromptResolvedBodyProps) => {
  const localize = useLocalize();

  if (isLoading) {
    return (
      <div className="text-text-secondary flex h-full flex-col items-center justify-center gap-2 text-sm">
        <Spinner
          className="size-5"
          aria-label={loadingLabel ?? localize('com_ui_prompt_resolving')}
        />
        <span>{loadingLabel ?? localize('com_ui_prompt_resolving')}</span>
      </div>
    );
  }

  if (error) {
    const canRetry = onRetry != null && canRetryError(error);
    const card = (
      <ErrorCard
        inline={quietError}
        quiet={quietError}
        message={getPromptResolveErrorMessage(error, localize)}
        action={
          canRetry
            ? {
                label: localize('com_ui_retry'),
                onClick: onRetry,
              }
            : undefined
        }
      />
    );
    return quietError ? <div className="flex h-full items-center p-3">{card}</div> : card;
  }

  return <PromptTextCard mainText={mainText} action={action} />;
};

export default PromptResolvedBody;
