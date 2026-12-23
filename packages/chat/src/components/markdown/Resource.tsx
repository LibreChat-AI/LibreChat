import { useContext, useMemo } from 'react';
import type { UIResource } from 'librechat-data-provider';
import type { ElementContent, Element } from 'hast';
import type { ElementType, ReactNode } from 'react';
import { ConversationResourcesContext } from '../../react/parts/media';
import { ResourceContext } from '../../react/parts/resources';
import ResourceCarousel from '../parts/ResourceCarousel';
import { markdownElements } from './elements';

type Drawn = { resource: UIResource; content: ReactNode };

const RESOURCE_TAGS = new Set(['mcp-ui-resource', 'mcp-ui-carousel']);

function idsOf(node: Element | undefined): string[] {
  const { resourceId, resourceIds } = node?.properties ?? {};
  if (Array.isArray(resourceIds)) {
    return resourceIds.map(String);
  }
  return resourceId == null ? [] : [String(resourceId)];
}

/**
 * What a marker names, as the host draws it: one resource in place, several in a carousel. An id
 * with no resource yet draws nothing and appears when the resource arrives.
 *
 * Kept until the ids, the resources or the host's slot change, so text streaming in after a
 * marker never asks the host to draw it again.
 */
function Resources({ node }: { node?: Element }): ReactNode {
  const scope = useContext(ResourceContext);
  const conversation = useContext(ConversationResourcesContext);
  const ids = idsOf(node).join(',');
  const drawn = useMemo(() => {
    const entries: Drawn[] = [];
    if (scope == null) {
      return entries;
    }
    const { render, resources, messageId, conversationId } = scope;
    for (const id of new Set(ids.split(','))) {
      const resource = resources.get(id) ?? conversation.get(id);
      const content = resource && render({ resource, messageId, conversationId });
      if (resource && content != null && typeof content !== 'boolean') {
        entries.push({ resource, content });
      }
    }
    return entries;
  }, [scope, conversation, ids]);
  if (drawn.length === 0) {
    return null;
  }
  /* Outside the reply's typography, so the host's own table or link looks as the host drew it. */
  return (
    <div className="not-prose contents whitespace-normal">
      {drawn.length === 1 ? (
        drawn[0].content
      ) : (
        <ResourceCarousel
          fitted
          resources={drawn.map(({ resource }) => resource)}
          renderResource={(resource) => drawn.find((entry) => entry.resource === resource)?.content}
        />
      )}
    </div>
  );
}

const holdsResource = (nodes: ElementContent[]): boolean =>
  nodes.some(
    (node) =>
      node.type === 'element' && (RESOURCE_TAGS.has(node.tagName) || holdsResource(node.children)),
  );

/** A paragraph; a `div` when it names a resource, since a host draws blocks a `p` cannot hold. */
function Paragraph({ node, children }: { node?: Element; children?: ReactNode }): ReactNode {
  const Plain = markdownElements.p;
  if (node == null || !holdsResource(node.children)) {
    return <Plain>{children}</Plain>;
  }
  return (
    <div
      dir="auto"
      data-resources=""
      className="mt-5 mb-2 whitespace-pre-wrap first:mt-0 empty:hidden"
    >
      {children}
    </div>
  );
}

/** The elements that draw a reply's markers, added where the host supplies `renderResource`. */
export const resourceElements: { [nodeType: string]: ElementType } = {
  p: Paragraph,
  'mcp-ui-resource': Resources,
  'mcp-ui-carousel': Resources,
};
