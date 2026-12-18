import { createContext } from 'react';
import type { UIResource } from 'librechat-data-provider';
import type { Context, ReactNode } from 'react';

/** One UI resource to draw where a reply names it. */
export type ResourceSlotProps = {
  /** As the tool returned it. Its content is untrusted: check `mimeType` before using it. */
  resource: UIResource;
  /** The message that names the resource, which may not be the one whose tool call returned it. */
  messageId: string;
  /** `''` for a message outside a conversation. */
  conversationId: string;
};

/** What a message's markdown needs to draw the UI resources its text names. */
export type ResourceScope = {
  /** The host's `slots.renderResource`. */
  render: (props: ResourceSlotProps) => ReactNode;
  messageId: string;
  conversationId: string;
  /** The message's own resources by id, those still streaming in included. */
  resources: ReadonlyMap<string, UIResource>;
};

/** Null where nothing draws resources, and markdown then leaves their markers as text. */
export const ResourceContext: Context<ResourceScope | null> = createContext<ResourceScope | null>(
  null,
);
