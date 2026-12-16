import type { Attachment } from './server';
import type { Chat } from '../scenarios';
import type { Speed } from '../view.mts';
import { ReplayServer } from './server';

/** What LibreChat calls a chat until it has written a title. */
const UNTITLED = 'New Chat';
const TITLE_MS = 1500;

/**
 * A LibreChat server with several saved conversations, newest first. A turn sent with no
 * conversation starts another, which takes `fresh`'s reply and gets its title a moment after that
 * reply is over, as LibreChat writes it.
 */
export class ReplayShelf {
  private readonly held = new Map<string, ReplayServer>();
  private started = 0;

  constructor(
    chats: Chat[],
    private readonly fresh: Chat,
    private readonly speed: Speed,
  ) {
    for (const chat of chats) this.held.set(chat.id, new ReplayServer(chat, speed));
  }

  async answer(url: URL, request: Request): Promise<Response> {
    const path = `${request.method} ${url.pathname}`;
    if (path === 'GET /api/convos') return this.list(url);
    if (path === 'POST /api/agents/chat/agents') {
      const { conversationId } = await request.clone().json();
      return (this.held.get(conversationId) ?? this.start()).answer(url, request);
    }
    const server = this.named(url) ?? (await this.stopped(request));
    return (server ?? new ReplayServer(this.fresh, this.speed)).answer(url, request);
  }

  attach(url: URL, reader: Attachment): () => void {
    const server = this.named(url);
    if (server) return server.attach(url, reader);
    queueMicrotask(() => reader.refuse(404));
    return () => undefined;
  }

  private start(): ReplayServer {
    this.started += 1;
    const chat: Chat = {
      ...this.fresh,
      id: `${this.fresh.id}-${this.started}`,
      title: UNTITLED,
      messages: [],
    };
    const server = new ReplayServer(chat, this.speed, undefined, () => {
      setTimeout(() => (chat.title = this.fresh.title), TITLE_MS);
    });
    this.held.set(chat.id, server);
    return server;
  }

  /** The chat a path names: its messages, its stream, its record. */
  private named({ pathname }: URL): ReplayServer | undefined {
    return pathname
      .split('/')
      .map((part) => this.held.get(decodeURIComponent(part)))
      .find((server) => server != null);
  }

  /** Stop names its chat in the body. */
  private async stopped(request: Request): Promise<ReplayServer | undefined> {
    if (request.method !== 'POST') return undefined;
    const body = await request.clone().json();
    return this.held.get(body.conversationId ?? body.streamId ?? body.abortKey);
  }

  private async list(url: URL): Promise<Response> {
    const lists = await Promise.all(
      [...this.held.values()]
        .reverse()
        .map(async (server) => (await server.answer(url, new Request(url))).json()),
    );
    return Response.json({
      conversations: lists.flatMap(({ conversations }) => conversations),
      nextCursor: null,
    });
  }
}
