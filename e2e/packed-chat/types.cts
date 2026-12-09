import chat = require('@librechat/chat');
import markdown = require('@librechat/chat/markdown');
import host = require('@librechat/chat/host');

const backend: typeof chat.createChatBackend = chat.createChatBackend;
const renderer: typeof markdown.Markdown = markdown.Markdown;
const root: typeof host.ChatRoot = host.ChatRoot;
export { backend, renderer, root };

// A missing declaration makes the imported entry `any` or fails module resolution.
type IsAny<T> = 0 extends 1 & T ? true : false;
const typed: [IsAny<typeof backend>, IsAny<typeof renderer>, IsAny<typeof root>] = [
  false,
  false,
  false,
];
export { typed };
