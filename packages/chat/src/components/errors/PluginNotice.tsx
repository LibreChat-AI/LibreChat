import { useId } from 'react';
import { cn, useLocalize } from '@librechat/client';
import { ShieldAlert, ShieldX } from 'lucide-react';
import type { ReactNode } from 'react';
import type { PluginRefusal } from '../../core/errors';
import { ErrorAction, ErrorActions } from './parts';

export type PluginNoticeProps = {
  refusal: PluginRefusal;
  /** What became of the text, after the plugin's own words. */
  outcome: string;
  /** The text was to be saved, not sent. */
  saving?: boolean;
  /** Asks the plugin again. Offered only where its check failed. */
  onRetry?: () => void;
  /** Goes ahead without the check, where the person may. */
  onSkip?: () => void;
  disabled?: boolean;
  className?: string;
};

/**
 * Says that a plugin kept a message back, or that its check failed, and what can be done. The one
 * card for it, wherever the text was written.
 */
export default function PluginNotice({
  refusal,
  outcome,
  saving = false,
  onRetry,
  onSkip,
  disabled = false,
  className,
}: PluginNoticeProps): ReactNode {
  const localize = useLocalize();
  const headingId = useId();
  const { failed, plugin, reason, slow = false, canSend } = refusal;
  const Icon = failed ? ShieldAlert : ShieldX;
  const skippable = canSend && onSkip != null;

  const cause = () => {
    if (!failed) {
      return reason;
    }
    if (saving) {
      return localize(slow ? 'com_ui_plugin_slow_unsaved' : 'com_ui_plugin_failed_unsaved');
    }
    return localize(slow ? 'com_ui_plugin_slow_unsent' : 'com_ui_plugin_failed_unsent');
  };
  const next = () => {
    if (!failed) {
      return outcome;
    }
    if (!skippable) {
      return localize('com_ui_plugin_retry_only');
    }
    return localize(saving ? 'com_ui_plugin_retry_or_save' : 'com_ui_plugin_retry_or_send');
  };
  const said = cause();

  return (
    <div
      role="alert"
      aria-labelledby={headingId}
      data-testid="plugin-notice"
      className={cn(
        'flex max-w-full min-w-0 items-start gap-3 rounded-xl border px-4 py-3 text-start text-sm wrap-anywhere',
        failed ? 'border-border-medium' : 'border-status-error-border bg-status-error-subtle',
        className,
      )}
    >
      <Icon
        className={cn(
          'mt-0.5 size-4 shrink-0',
          failed ? 'text-text-primary' : 'text-text-destructive',
        )}
        aria-hidden="true"
      />
      <div className="text-text-primary min-w-0">
        <p id={headingId} className="font-semibold">
          {localize(failed ? 'com_ui_plugin_check_failed' : 'com_ui_plugin_refused', {
            0: plugin,
          })}
        </p>
        {said && <p className="whitespace-pre-wrap">{said}</p>}
        <p className="text-text-secondary mt-1 text-xs">{next()}</p>
        {failed && onRetry != null && (
          <div className="mt-2">
            <ErrorActions>
              <ErrorAction variant="outline" onClick={onRetry} disabled={disabled}>
                {localize('com_ui_try_again')}
              </ErrorAction>
              {skippable && (
                <ErrorAction variant="outline" onClick={onSkip} disabled={disabled}>
                  {localize(saving ? 'com_ui_plugin_save_anyway' : 'com_ui_plugin_send_anyway')}
                </ErrorAction>
              )}
            </ErrorActions>
          </div>
        )}
      </div>
    </div>
  );
}
