import { Suspense, useMemo } from 'react';
import { atom, useAtom } from 'jotai';
import { Button } from '@librechat/client';
import {
  DEFAULT_MCP_APP_ACTION_PREVIEW_CHARS,
  isHtmlMediaType,
  isMcpAppMimeType,
  resolveMCPUIResourceMimeType,
} from 'librechat-data-provider';
import type { UIResource } from 'librechat-data-provider';
import type { ComponentProps } from 'react';
import type { TAskFunction } from '~/common';
import {
  useIsMessagesViewReadOnly,
  useOptionalMessagesConversation,
} from '~/Providers/MessagesViewContext';
import { importWithRecovery, lazyWithRecovery } from '~/lib/assets/lazy';
import { useMCPAppsPolicy } from '~/Providers/MCPAppsPolicyContext';
import { formatUIAction, OVERSIZED_UI_ACTION } from './actions';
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
  const isAway = useAway();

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
            onUIAction={
              onSubmit
                ? async (result) => {
                    const text = formatUIAction(result, limit);
                    if (text)
                      setPending((current) => (typeof current === 'string' ? current : text));
                  }
                : undefined
            }
          />
        </Suspense>
      )}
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
