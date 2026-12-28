import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { atom, useAtom } from 'jotai';
import { Button } from '@librechat/client';
import {
  DEFAULT_MCP_APP_ACTION_PREVIEW_CHARS,
  isHtmlMediaType,
  isMcpAppMimeType,
  resolveMCPUIResourceMimeType,
} from 'librechat-data-provider';
import type { UIResource } from 'librechat-data-provider';
import type { UIActionResult } from '@mcp-ui/client';
import type { ComponentProps } from 'react';
import type { TAskFunction } from '~/common';
import {
  useIsMessagesViewReadOnly,
  useOptionalMessagesConversation,
} from '~/Providers/MessagesViewContext';
import { formatUIAction, OVERSIZED_UI_ACTION, parseLinkAction } from './actions';
import { importWithRecovery, lazyWithRecovery } from '~/lib/assets/lazy';
import { useMCPAppsPolicy } from '~/Providers/MCPAppsPolicyContext';
import LinkDialog from '~/components/Exhibit/LinkDialog';
import { Away, useAway } from '~/components/Away';
import { MCPAppLoading } from './MCPAppFrame';
import { useLocalize } from '~/hooks';

/** The SDK behind this renderer is large, and only a deployment that serves legacy HTML needs it. */
const LegacyUIResourceRenderer = lazyWithRecovery(() =>
  importWithRecovery(() => import('@mcp-ui/client')).then((m) => ({
    default: m.UIResourceRenderer,
  })),
);

type LegacyRendererProps = ComponentProps<typeof LegacyUIResourceRenderer>;

type UIResourceRendererProps = Omit<
  LegacyRendererProps,
  'resource' | 'remoteDomProps' | 'supportedContentTypes' | 'onUIAction'
> & {
  resource: UIResource;
  onSubmit?: TAskFunction;
};

type LinkError = { code: string; message: string };

type PendingLink = {
  url: string;
  resolve: (value: { opened: true }) => void;
  reject: (reason: LinkError) => void;
};

/**
 * Fixed browser UI interaction guard matching `Exhibit/Frame.tsx` (`ASK_AGAIN_MS`): after a user
 * declines a link dialog, reject rapid re-asks for 1 s so a card cannot trap them in modal loops.
 * Kept as a UI interaction constant rather than a deployment YAML knob.
 */
const DECLINE_COOLDOWN_MS = 1_000;

/** Shared across all mounted cards so a second card cannot stack over an open dialog or alternate after decline. */
let activeLinkDialog: PendingLink | null = null;
let linkQuietUntil = 0;

export function isSupportedUIResource(
  resource: UIResource | null | undefined,
): resource is UIResource {
  if (!resource || (resource.mimeType != null && typeof resource.mimeType !== 'string')) {
    return false;
  }
  const mimeType = resolveMCPUIResourceMimeType(resource.mimeType);
  return !isMcpAppMimeType(mimeType) && isHtmlMediaType(mimeType);
}

/** Restricts legacy MCP-UI rendering to sandboxed inline HTML resources. */
export default function UIResourceRenderer(props: UIResourceRendererProps) {
  const { legacyHtmlEnabled, maxActionPreviewChars = DEFAULT_MCP_APP_ACTION_PREVIEW_CHARS } =
    useMCPAppsPolicy();
  const readOnly = useIsMessagesViewReadOnly();
  const { conversationId } = useOptionalMessagesConversation();

  if (!legacyHtmlEnabled || !isSupportedUIResource(props.resource)) return null;
  return (
    <LegacyView
      key={JSON.stringify([
        conversationId,
        props.resource.resourceId,
        props.resource.uri,
        readOnly,
        maxActionPreviewChars,
      ])}
      {...props}
      limit={maxActionPreviewChars}
      onSubmit={readOnly ? undefined : props.onSubmit}
    />
  );
}

function LegacyView({
  resource,
  htmlProps,
  onSubmit,
  limit,
  ...props
}: UIResourceRendererProps & { limit: number }) {
  const localize = useLocalize();
  const proposal = useMemo(() => atom<ReturnType<typeof formatUIAction>>(undefined), []);
  const [pending, setPending] = useAtom(proposal);
  const [pendingLinkUrl, setPendingLinkUrl] = useState<string | null>(null);
  const pendingLinkRef = useRef<PendingLink | null>(null);
  const endRef = useRef<HTMLSpanElement>(null);
  const isAway = useAway();

  const settleLink = useCallback(
    (approved: boolean, code: 'declined' | 'cancelled' = 'declined') => {
      const current = pendingLinkRef.current;
      if (!current) {
        return;
      }
      pendingLinkRef.current = null;
      if (activeLinkDialog === current) {
        activeLinkDialog = null;
      }
      setPendingLinkUrl(null);
      if (approved) {
        current.resolve({ opened: true });
      } else {
        if (code === 'declined') {
          linkQuietUntil = performance.now() + DECLINE_COOLDOWN_MS;
        }
        current.reject({
          code,
          message:
            code === 'declined' ? 'Link request declined' : 'Link confirmation was cancelled',
        });
      }
    },
    [],
  );

  useEffect(
    () => () => {
      settleLink(false, 'cancelled');
    },
    [settleLink],
  );

  const handleUIAction = useCallback(
    async (result: UIActionResult) => {
      if (result?.type === 'link') {
        const parsed = parseLinkAction(result, limit);
        if (!parsed.ok) {
          return Promise.reject<never>({
            code: parsed.code,
            message:
              parsed.code === 'url_too_long'
                ? 'Link URL exceeds the maximum allowed length'
                : 'Only http and https links are allowed',
          });
        }
        if (activeLinkDialog !== null) {
          return Promise.reject<never>({
            code: 'busy',
            message: 'Another link confirmation is already open',
          });
        }
        if (performance.now() < linkQuietUntil) {
          return Promise.reject<never>({
            code: 'rate_limited',
            message: 'Link confirmation was recently declined',
          });
        }
        return new Promise<{ opened: true }>((resolve, reject) => {
          const entry: PendingLink = { url: parsed.url, resolve, reject };
          activeLinkDialog = entry;
          pendingLinkRef.current = entry;
          setPendingLinkUrl(parsed.url);
        });
      }
      if (!onSubmit) {
        return;
      }
      const text = formatUIAction(result, limit);
      if (text) {
        setPending((current) => (typeof current === 'string' ? current : text));
      }
    },
    [limit, onSubmit, setPending],
  );

  const safeResource = { ...resource };
  const safeHtmlProps = { ...htmlProps };
  delete safeResource.contentType;
  safeResource.mimeType = 'text/html';
  delete safeHtmlProps.sandboxPermissions;

  return (
    <>
      {isAway ? (
        <Away isView />
      ) : (
        <Suspense
          fallback={
            <span className="relative block min-h-16">
              <MCPAppLoading live={false} />
            </span>
          }
        >
          <LegacyUIResourceRenderer
            {...props}
            resource={safeResource}
            htmlProps={safeHtmlProps}
            supportedContentTypes={['rawHtml']}
            onUIAction={handleUIAction}
          />
        </Suspense>
      )}
      <span ref={endRef} tabIndex={-1} className="sr-only" />
      <LinkDialog
        url={pendingLinkUrl}
        description={localize('com_ui_mcp_link_info')}
        onApprove={() => settleLink(true)}
        onClose={() => settleLink(false, 'declined')}
        onClosed={() => {
          const frame = endRef.current?.previousElementSibling;
          (frame instanceof HTMLIFrameElement ? frame : endRef.current)?.focus();
        }}
      />
      {pending === OVERSIZED_UI_ACTION && onSubmit && (
        <span
          role="status"
          className="border-border-medium bg-surface-primary block rounded-md border p-3"
        >
          {localize('com_ui_mcp_message_too_large', { 0: limit })}
        </span>
      )}
      {typeof pending === 'string' && onSubmit && (
        <span className="border-border-medium bg-surface-primary block rounded-md border p-3">
          <span className="block font-medium">{localize('com_ui_review_mcp_message')}</span>
          <span className="my-2 block max-h-48 overflow-auto break-words whitespace-pre-wrap">
            {pending}
          </span>
          <span className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" onClick={() => setPending(undefined)}>
              {localize('com_ui_cancel')}
            </Button>
            <Button
              type="button"
              onClick={() => {
                if (onSubmit({ text: pending }) !== false) setPending(undefined);
              }}
            >
              {localize('com_ui_send_as_new')}
            </Button>
          </span>
        </span>
      )}
    </>
  );
}
