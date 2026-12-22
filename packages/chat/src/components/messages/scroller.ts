/**
 * The box a chat's messages scroll in. A click on a message gives it the focus, without a ring and
 * without a stop for Tab. Otherwise the focus goes to whatever focusable element the host has
 * around the chat, such as a dialog, and the arrow and page keys no longer scroll the messages.
 */
export const scroller: { tabIndex: number; className: string } = {
  tabIndex: -1,
  className: 'h-full w-full scrollbar-gutter-stable overflow-y-auto focus:outline-hidden',
};
