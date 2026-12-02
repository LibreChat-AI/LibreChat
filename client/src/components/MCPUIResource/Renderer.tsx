import { Suspense, useState } from 'react';
import { Button } from '@librechat/client';
import {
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
import { formatUIAction, OVERSIZED_UI_ACTION, UI_ACTION_LIMIT } from './actions';
import { importWithRecovery, lazyWithRecovery } from '~/lib/assets/lazy';
import { useMCPAppsPolicy } from '~/Providers/MCPAppsPolicyContext';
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
  const { legacyHtmlEnabled } = useMCPAppsPolicy();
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
      ])}
      {...props}
      onSubmit={readOnly ? undefined : props.onSubmit}
    />
  );
}

function LegacyView({ resource, htmlProps, onSubmit, ...props }: UIResourceRendererProps) {
  const localize = useLocalize();
  const [pending, setPending] = useState<ReturnType<typeof formatUIAction>>();

  const safeResource = { ...resource };
  const safeHtmlProps = { ...htmlProps };
  delete safeResource.contentType;
  safeResource.mimeType = 'text/html';
  delete safeHtmlProps.sandboxPermissions;

  return (
    <>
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
                  const text = formatUIAction(result);
                  if (text) setPending((current) => (typeof current === 'string' ? current : text));
                }
              : undefined
          }
        />
      </Suspense>
      {pending === OVERSIZED_UI_ACTION && (
        <span
          role="status"
          className="border-border-medium bg-surface-primary block rounded-md border p-3"
        >
          {localize('com_ui_mcp_message_too_large', { 0: UI_ACTION_LIMIT })}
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
