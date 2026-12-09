import chat = require('@librechat/chat');
import markdown = require('@librechat/chat/markdown');
import host = require('@librechat/chat/host');

const backend: typeof chat.createChatBackend = chat.createChatBackend;
const renderer: typeof markdown.Markdown = markdown.Markdown;
const atom: typeof host.toastState = host.toastState;
export { backend, renderer, atom };

// A missing declaration makes the imported entry `any` or fails module resolution.
type IsAny<T> = 0 extends 1 & T ? true : false;
const typed: [IsAny<typeof backend>, IsAny<typeof renderer>, IsAny<typeof atom>] = [
  false,
  false,
  false,
];
export { typed };
