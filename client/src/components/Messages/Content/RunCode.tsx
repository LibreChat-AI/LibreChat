import React, { useState, useMemo, useCallback, useEffect, useRef } from 'react';
import { isAxiosError } from 'axios';
import debounce from 'lodash/debounce';
import { Tools } from 'librechat-data-provider';
import { SquareTerminal, Check, X } from 'lucide';
import { MorphIcon, Spinner, TooltipAnchor, useToastContext } from '@librechat/client';
import type { RunCodeProps } from '@librechat/chat/components';
import type { IconNode } from '@librechat/client';
import { useChatSettings } from '~/Providers/ChatSettingsContext';
import { useToolCallMutation } from '~/data-provider';
import { cn, normalizeLanguage } from '~/utils';
import { useMessageContext } from '~/Providers';
import { useLocalize } from '~/hooks';

/** Whether a rule of the server refused the program, so trying again does not help. */
const isNotAllowed = (error: unknown): boolean =>
  isAxiosError<{ code?: unknown }>(error) && error.response?.data?.code === 'tool_not_allowed';

type RunState = 'idle' | 'loading' | 'success' | 'error';

const stateIcons: Record<RunState, IconNode> = {
  idle: SquareTerminal,
  loading: SquareTerminal,
  success: Check,
  error: X,
};

const RunCode: React.FC<RunCodeProps> = React.memo(
  ({ lang, codeRef, blockIndex, iconOnly = false }) => {
    const localize = useLocalize();
    const { showToast } = useToastContext();
    const execute = useToolCallMutation(Tools.execute_code, {
      onError: (error) => {
        const message = isNotAllowed(error)
          ? 'com_ui_run_code_not_allowed'
          : 'com_ui_run_code_error';
        showToast({ message: localize(message), status: 'error' });
      },
    });

    const { messageId, conversationId, partIndex } = useMessageContext();
    const normalizedLang = useMemo(() => normalizeLanguage(lang), [lang]);
    const { isTemporary } = useChatSettings();
    /** Read at execution time, so toggling temporary chat neither rebuilds the debounced run
     *  (cancelling one already clicked) nor sends the flag the click was made under. */
    const isTemporaryRef = useRef(isTemporary);
    isTemporaryRef.current = isTemporary;

    const handleExecute = useCallback(async () => {
      const codeString: string = codeRef.current?.textContent ?? '';
      if (
        typeof codeString !== 'string' ||
        codeString.length === 0 ||
        typeof normalizedLang !== 'string' ||
        normalizedLang.length === 0
      ) {
        return;
      }

      execute.mutate({
        partIndex,
        messageId,
        blockIndex,
        conversationId: conversationId ?? '',
        lang: normalizedLang,
        code: codeString,
        isTemporary: isTemporaryRef.current,
      });
    }, [codeRef, execute, partIndex, messageId, blockIndex, conversationId, normalizedLang]);

    const debouncedExecute = useMemo(
      () => debounce(handleExecute, 1000, { leading: true }),
      [handleExecute],
    );

    useEffect(() => {
      return () => {
        debouncedExecute.cancel();
      };
    }, [debouncedExecute]);

    const [runState, setRunState] = useState<RunState>('idle');
    const timerRef = useRef<ReturnType<typeof setTimeout>>();

    useEffect(() => {
      if (execute.isLoading) {
        setRunState('loading');
      } else if (runState === 'loading') {
        const next: RunState = execute.isError ? 'error' : 'success';
        setRunState(next);
        timerRef.current = setTimeout(() => setRunState('idle'), next === 'error' ? 2000 : 1500);
      }
      return () => clearTimeout(timerRef.current);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [execute.isLoading, execute.isError]);

    if (typeof normalizedLang !== 'string' || normalizedLang.length === 0) {
      return null;
    }

    const isLoading = runState === 'loading';
    const isSuccess = runState === 'success';
    const isError = runState === 'error';
    const isIdle = runState === 'idle';
    const label = localize('com_ui_run_code');

    const stateIcon = stateIcons[runState];

    const button = (
      <button
        type="button"
        onClick={debouncedExecute}
        disabled={isLoading}
        aria-label={label}
        aria-busy={isLoading || undefined}
        className={cn(
          'text-text-secondary duration-theme-fast transition-reveal inline-flex items-center justify-center ease-out select-none motion-reduce:transition-none',
          'hover:bg-surface-hover hover:text-text-primary',
          'focus-visible:ring-focus-control focus-visible:ring-2 focus-visible:outline-hidden',
          'disabled:pointer-events-none disabled:opacity-50',
          isError && 'text-text-destructive hover:text-text-destructive',
          iconOnly
            ? 'rounded-lg p-1.5'
            : 'ms-auto gap-2 rounded-lg p-1.5 md:rounded-md md:px-2 md:py-1',
        )}
      >
        <span className="relative flex size-4 items-center justify-center" aria-hidden="true">
          <span
            className={cn(
              'duration-theme-normal absolute flex items-center justify-center transition-opacity motion-reduce:transition-none',
              isLoading ? 'opacity-0' : 'opacity-100',
            )}
          >
            <MorphIcon icon={stateIcon} size="1rem" />
          </span>
          <span
            className={cn(
              'duration-theme-normal absolute transition-opacity motion-reduce:transition-none',
              isLoading ? 'opacity-100' : 'opacity-0',
            )}
          >
            {isLoading && <Spinner className="m-auto size-4" />}
          </span>
        </span>
        {!iconOnly && (
          <span className="relative hidden overflow-hidden md:block">
            <span
              className={cn(
                'duration-theme-normal transition-slide block whitespace-nowrap ease-out motion-reduce:transition-none',
                isIdle ? 'translate-y-0 opacity-100' : '-translate-y-full opacity-0',
              )}
            >
              {localize('com_ui_run_code')}
            </span>
            <span
              className={cn(
                'duration-theme-normal transition-slide absolute inset-0 whitespace-nowrap ease-out motion-reduce:transition-none',
                isLoading ? 'translate-y-0 opacity-100' : 'translate-y-full opacity-0',
              )}
            >
              {localize('com_ui_running')}
            </span>
            <span
              className={cn(
                'duration-theme-normal transition-slide absolute inset-0 whitespace-nowrap ease-out motion-reduce:transition-none',
                isSuccess ? 'translate-y-0 opacity-100' : 'translate-y-full opacity-0',
              )}
            >
              {localize('com_ui_complete')}
            </span>
            <span
              className={cn(
                'duration-theme-normal transition-slide absolute inset-0 whitespace-nowrap ease-out motion-reduce:transition-none',
                isError ? 'translate-y-0 opacity-100' : 'translate-y-full opacity-0',
              )}
            >
              {localize('com_ui_failed')}
            </span>
          </span>
        )}
      </button>
    );

    return <TooltipAnchor description={label} render={button} />;
  },
);

export default RunCode;
