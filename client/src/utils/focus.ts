/** Popups that own focus while they are open. */
const popupSelector = '[role="menu"],[role="listbox"],[role="dialog"],[role="alertdialog"]';
/** How Radix and Ariakit mark a popup that is only finishing its exit animation. */
const closingSelector = '[data-state="closed"],[data-leave]';

const isOpen = (popup: Element): boolean => {
  if (popup.matches(closingSelector)) {
    return false;
  }
  const { width, height } = popup.getBoundingClientRect();
  if (width === 0 || height === 0) {
    return false;
  }
  const style = getComputedStyle(popup);
  return style.visibility !== 'hidden' && style.display !== 'none';
};

/**
 * Whether the person has a popup open. A popup closes as soon as focus moves outside it, so
 * focus nobody asked for must not be taken while this holds.
 *
 * Presence is not openness here: the composer keeps dialog-role nodes mounted
 * and zero-sized, so an open popup has to be judged by whether it renders.
 */
export const hasOpenPopup = (doc: Document = document): boolean =>
  Array.from(doc.querySelectorAll(popupSelector)).some(isOpen);

let pendingChatFocus: 'claim' | 'offer' | null = null;

/**
 * Transient cross-navigation focus intent for the chat composer. Carried
 * outside `location.state` so consuming it needs no second state-clearing
 * navigation, which doubled every router-context sweep per conversation
 * switch; being transient, it also never re-fires from history entries on
 * back/forward navigation.
 *
 * `yields` marks a chat that settled on its own, such as one still loading after a reload,
 * rather than one the person just chose: it leaves focus in a popup they opened meanwhile.
 */
export const requestChatFocus = ({ yields = false }: { yields?: boolean } = {}): void => {
  pendingChatFocus = yields ? 'offer' : 'claim';
};

export const consumeChatFocus = (): boolean => {
  const request = pendingChatFocus;
  pendingChatFocus = null;
  return request === 'claim' || (request === 'offer' && !hasOpenPopup());
};
