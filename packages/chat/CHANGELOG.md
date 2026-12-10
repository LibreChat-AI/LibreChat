# Changelog

## 0.1.0-next.1

- Add `ChatPanel` to `@librechat/chat/host`: one component for conversation history, agent selection, the composer, transcript recovery, and stock tool and attachment rendering. The host supplies the backend URL, current request headers and a non-secret session key.
- Export the building blocks for hosts that compose their own layout: `ChatHistory` for paginated conversation history, `ChatComposer` for drafts and sends, and `ChatTranscript` for loading saved messages and reattaching to a running generation.
- Hydrate stored tool output previews through the stock tool card when `ChatRoot` is given a backend and session key.
- No new routes or peer dependencies. Uploads, rich file previews, approval requests and default MCP UI rendering are not included yet.

## 0.1.0-next.0

- Package chat for an external React host without requiring other LibreChat packages or Tailwind.
- Add a scoped standalone stylesheet and generation transport for authenticated LibreChat servers.
