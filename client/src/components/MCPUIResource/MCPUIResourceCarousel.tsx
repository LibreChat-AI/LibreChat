import React, { useMemo } from 'react';
import { ResourceCarousel } from '@librechat/chat/components';
import type { UIResource } from 'librechat-data-provider';
import { useConversationUIResources } from '~/hooks/Messages/useConversationUIResources';
import { useMessagePartsHost } from '~/Providers/MessagePartsHostContext';
import UIResourceRenderer, { isSupportedUIResource } from './Renderer';
import { useMCPAppsPolicy } from '~/Providers/MCPAppsPolicyContext';
import { useOptionalMessagesConversation } from '~/Providers';

interface MCPUIResourceCarouselProps {
  node: {
    properties: {
      resourceIds?: string[];
    };
  };
}

export function MCPUIResourceCarousel(props: MCPUIResourceCarouselProps) {
  const ask = useMessagePartsHost().useMessagesAsk();
  const { legacyHtmlEnabled } = useMCPAppsPolicy();
  const { conversationId } = useOptionalMessagesConversation();

  const conversationResourceMap = useConversationUIResources(conversationId ?? undefined);

  const uiResources = useMemo(() => {
    const { resourceIds = [] } = props.node.properties;

    return resourceIds.map((id) => conversationResourceMap.get(id)).filter(isSupportedUIResource);
  }, [props.node.properties, conversationResourceMap]);

  if (!legacyHtmlEnabled || uiResources.length === 0) {
    return null;
  }

  return (
    <ResourceCarousel
      resources={uiResources}
      renderResource={(resource: UIResource) => (
        <UIResourceRenderer
          resource={resource}
          onSubmit={ask}
          htmlProps={{ autoResizeIframe: { width: true, height: true } }}
        />
      )}
    />
  );
}
