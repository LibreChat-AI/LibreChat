import type { ComponentType } from 'react';
import type { MCPAppResourceOccurrence } from '../../core/apps';
import type { MessagePartsHost } from '../../react/host';
import type { ToolRenderProps } from '../partTypes';
import { createMessagePartsHost } from '../../react/host';
import { contentPartsRenderer } from '../contentRenderer';
import { extendPartRenderers, partRenderers } from '../partRenderers';

export type ChatToolCardProps = ToolRenderProps;
export type ChatResourceCardProps = Omit<MCPAppResourceOccurrence, 'key'> & { ordinal: number };
export type ChatRenderers = {
  /** Render tool results by the exact backend tool name. This does not register an executable tool. */
  tools?: Readonly<Record<string, ComponentType<ChatToolCardProps>>>;
  /** Render recognized UI resources by exact URI. */
  resources?: Readonly<Record<string, ComponentType<ChatResourceCardProps>>>;
};

export function createRendererHost(renderers: ChatRenderers): MessagePartsHost {
  const tools = Object.fromEntries(
    Object.entries(renderers.tools ?? {}).map(([name, Card]) => [
      name,
      (props: ChatToolCardProps) => <Card {...props} />,
    ]),
  );
  const base = partRenderers();
  const resources = new Map(Object.entries(renderers.resources ?? {}));
  return createMessagePartsHost({
    renderContentParts: contentPartsRenderer({
      renderers: extendPartRenderers(
        {
          tools,
          matchTool: (call) =>
            call.name != null && Object.prototype.hasOwnProperty.call(tools, call.name)
              ? tools[call.name]
              : base.matchTool?.(call),
        },
        base,
      ),
      renderApp:
        resources.size === 0
          ? undefined
          : (occurrence, ordinal) => {
              const Card = resources.get(occurrence.resource.uri);
              return Card ? (
                <Card
                  attachment={occurrence.attachment}
                  resource={occurrence.resource}
                  ordinal={ordinal}
                />
              ) : null;
            },
    }),
  });
}
