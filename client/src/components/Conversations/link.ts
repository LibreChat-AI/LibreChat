import { withBasePath } from '~/utils/redirect';

/** The chat's own address, for use outside of this page. It opens for the person whose chat it
 *  is; a link for others is made by sharing the chat. */
export const chatUrl = (conversationId: string): string =>
  new URL(withBasePath(`/c/${conversationId}`), window.location.origin).href;
