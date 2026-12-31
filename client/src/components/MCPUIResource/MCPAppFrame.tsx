import React, { useEffect, useState } from 'react';
import { ErrorCard, Spinner } from '@librechat/client';
import type { UIResource } from 'librechat-data-provider';
import type { MCPAppFrameState } from '~/hooks/MCP';
import { getResourceKey } from '~/utils/mcpApps';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

const OVERLAY_CLASS =
  'absolute inset-0 flex items-center gap-2 rounded-lg border border-border-light bg-surface-secondary px-4 py-3 text-sm text-text-secondary';

/**
 * The loading overlay of an interactive view. It is also the Suspense fallback while a view's code
 * downloads, so a view reads the same before and after its module arrives. It is a span so it stays
 * valid wherever a view can render, including inside a markdown paragraph. The frame's own overlay
 * is the one live region of a view: a fallback passes `live={false}`, because the frame that
 * replaces it announces the same loading, and a legacy resource that arrives with the transcript
 * would otherwise announce it once per resource.
 */
export function MCPAppLoading({
  centered = false,
  spinner = false,
  live = true,
}: {
  centered?: boolean;
  spinner?: boolean;
  live?: boolean;
}) {
  const localize = useLocalize();
  return (
    <span
      className={centered ? `${OVERLAY_CLASS} justify-center` : OVERLAY_CLASS}
      role={live ? 'status' : undefined}
    >
      {spinner && <Spinner className="size-4" aria-hidden="true" />}
      {localize('com_ui_loading_interactive_view')}
    </span>
  );
}

/**
 * The bridge iframe for one MCP App view plus its loading and failure overlays. The surface owns the
 * positioned container (and its definite height); this owns everything that must stay identical
 * across surfaces, including the sandbox tokens and the reveal rule.
 */
export function MCPAppFrame({
  frame,
  resource,
  centered = false,
  spinner = false,
}: {
  frame: MCPAppFrameState;
  resource: UIResource;
  centered?: boolean;
  spinner?: boolean;
}) {
  const localize = useLocalize();
  const scope = JSON.stringify([
    getResourceKey(resource),
    resource.serverBinding ?? '',
    resource.text ?? '',
  ]);
  const [retry, setRetry] = useState<{
    scope: string;
    attempt: number;
    sawLoading: boolean;
    kind: 'failed' | 'timedOut';
    failed: boolean;
  } | null>(null);
  const current = retry?.scope === scope ? retry : null;
  const failed = frame.status === 'timedOut' || frame.status === 'failed';
  const retrying = current != null && frame.status === 'loading';
  const retryFailed =
    failed && current != null && (current.sawLoading || frame.attempt !== current.attempt);
  const manualRetryFailed = (current?.failed ?? false) || retryFailed;
  const retryingKind = retrying ? current.kind : null;
  const errorKind = failed ? frame.status : retryingKind;

  useEffect(() => {
    if (retry == null) {
      return;
    }
    if (retry.scope !== scope || frame.status === 'ready' || frame.status === 'tornDown') {
      setRetry(null);
    } else if (frame.status === 'loading' && !retry.sawLoading) {
      setRetry({ ...retry, sawLoading: true });
    } else if (retryFailed && !retry.failed) {
      setRetry({
        ...retry,
        sawLoading: false,
        kind: frame.status as 'failed' | 'timedOut',
        failed: true,
        attempt: frame.attempt,
      });
    }
  }, [frame.attempt, frame.status, retry, retryFailed, scope]);

  if (frame.kind !== 'app') {
    return null;
  }

  const handleRetry = () => {
    if (!frame.canRetry || retrying) {
      return;
    }
    setRetry({
      scope,
      attempt: frame.attempt,
      sawLoading: false,
      kind: frame.status === 'failed' ? 'failed' : 'timedOut',
      failed: manualRetryFailed,
    });
    frame.onRetry();
  };

  return (
    <>
      {frame.status === 'loading' && !retrying && (
        <MCPAppLoading centered={centered} spinner={spinner} />
      )}
      {errorKind != null && (
        <div className={cn('absolute inset-0 flex items-center', centered && 'justify-center')}>
          <ErrorCard
            className="w-full"
            message={localize(
              errorKind === 'failed'
                ? 'com_ui_mcp_app_load_error'
                : 'com_ui_mcp_app_failed_to_load',
            )}
            manualRetryFailed={manualRetryFailed}
            action={
              retrying || frame.canRetry
                ? {
                    label: localize('com_ui_retry'),
                    'aria-busy': retrying,
                    onClick: handleRetry,
                  }
                : undefined
            }
          />
        </div>
      )}
      {frame.sandboxUrl && (
        <iframe
          ref={frame.iframeRef}
          data-sandbox-url={frame.sandboxUrl}
          sandbox="allow-scripts allow-same-origin allow-forms"
          className={
            frame.status === 'ready' ? 'visible size-full border-0' : 'invisible size-full border-0'
          }
          title={localize('com_ui_mcp_app_frame_title', { 0: resource.toolName ?? '' })}
        />
      )}
    </>
  );
}
