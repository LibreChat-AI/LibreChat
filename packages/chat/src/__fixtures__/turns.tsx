import { StrictMode } from 'react';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import type { ChatController, ChatControllerOptions } from '../components/pane/controller';
import type { ChatPanelEvent } from '../components/pane/events';
import type { ChatTarget } from '../components/pane/target';
import type { Answer, Call } from './server';
import { createChatController } from '../components/pane/controller';
import { ChatPanel } from '../components/pane/Panel';
import { Stream } from './stream';
import { serve } from './server';

export interface TurnPrompt {
  messageId: string;
  conversationId: string;
  parentMessageId: string;
  isCreatedByUser: boolean;
  text: string;
}

export interface TurnReply extends TurnPrompt {
  endpoint: string;
  model: string;
}

export interface TurnFinal {
  final: boolean;
  conversation: { conversationId: string };
  requestMessage: TurnPrompt;
  responseMessage: TurnReply & Record<string, unknown>;
  [key: string]: unknown;
}

export interface TurnsServer {
  calls: Call[];
  close(): void;
}

export interface TurnsHarness {
  readonly routes: Record<string, Answer | undefined>;
  readonly server: TurnsServer;
  readonly events: ChatPanelEvent[];
  listen: (event: ChatPanelEvent) => void;
  panel: (
    chat: ChatController,
    onEvent?: (event: ChatPanelEvent) => void,
    sessionKey?: string,
  ) => ReactElement;
  turns: () => Extract<ChatPanelEvent, { type: 'turn' }>[];
  brief: () => string[];
}

export const id = 'saved-chat';
export const target: ChatTarget = { endpoint: 'openAI', model: 'large' };
export const analyst: ChatTarget = { endpoint: 'agents', agentId: 'agent_analyst' };
export const prompt: TurnPrompt = {
  messageId: 'prompt',
  conversationId: id,
  parentMessageId: '00000000-0000-0000-0000-000000000000',
  isCreatedByUser: true,
  text: 'Which region led?',
};
export const reply: TurnReply = {
  ...prompt,
  messageId: 'answer',
  parentMessageId: 'prompt',
  isCreatedByUser: false,
  endpoint: 'openAI',
  model: 'large',
  text: 'North led.',
};
export const SECRET = 'nobody else may read this';

export const start = (conversationId: string, createdAt = 3000): Answer => ({
  body: {
    streamId: conversationId,
    conversationId,
    generationCreatedAt: createdAt,
    generationProtocolVersion: 2,
    status: 'started',
  },
});

export function setupTurnsHarness(): TurnsHarness {
  let routes: Record<string, Answer | undefined> = {};
  let server: TurnsServer = { calls: [], close: () => undefined };
  let events: ChatPanelEvent[] = [];

  beforeEach(() => {
    events = [];
    routes = {
      'GET /api/config': { body: {} },
      'GET /api/convos': { body: { conversations: [], nextCursor: null } },
      [`GET /api/convos/${id}`]: {
        body: { conversationId: id, title: 'Regions', endpoint: 'openAI', model: 'large' },
      },
      'GET /api/agents': { body: { data: [{ id: 'agent_analyst', name: 'Analyst' }] } },
      [`GET /api/messages/${id}`]: { body: [prompt, reply] },
      [`GET /api/agents/chat/status/${id}`]: { body: { active: false } },
      'GET /api/agents/chat/status/new-chat': { body: { active: false } },
      'GET /api/messages/new-chat': { body: [] },
      'POST /api/agents/chat/openAI': start('new-chat'),
      'POST /api/agents/chat/agents': start('new-chat'),
      'POST /api/agents/chat/abort': { body: { success: true, aborted: 'new-chat' } },
    };
    server = serve(routes);
  });

  afterEach(() => {
    jest.useRealTimers();
    server.close();
  });

  const listen = (event: ChatPanelEvent): void => {
    events.push(event);
  };
  const panel = (
    chat: ChatController,
    onEvent: (event: ChatPanelEvent) => void = listen,
    sessionKey = 'reader',
  ): ReactElement => (
    <StrictMode>
      <ChatPanel
        baseUrl="https://chat.example"
        headers={() => ({})}
        sessionKey={sessionKey}
        chat={chat}
        onEvent={onEvent}
      />
    </StrictMode>
  );
  const turns = (): Extract<ChatPanelEvent, { type: 'turn' }>[] =>
    events.filter(
      (event): event is Extract<ChatPanelEvent, { type: 'turn' }> => event.type === 'turn',
    );
  const brief = (): string[] =>
    turns().map((event) => ('trigger' in event ? `${event.phase} ${event.trigger}` : event.phase));

  return {
    get routes() {
      return routes;
    },
    get server() {
      return server;
    },
    get events() {
      return events;
    },
    listen,
    panel,
    turns,
    brief,
  };
}

export const create = (options?: ChatControllerOptions): ChatController =>
  createChatController({ defaultTarget: target, ...options });

export const ready = (chat: ChatController): Promise<void> =>
  waitFor(() =>
    expect(chat.getSnapshot()).toMatchObject({ status: 'ready', targetStatus: 'ready' }),
  );

export const last = (): Stream => Stream.opened[Stream.opened.length - 1];

export const opened = (count = 1): Promise<void> =>
  waitFor(() => expect(Stream.opened).toHaveLength(count));

export const write = (...frames: object[]): Promise<void> =>
  act(async () => last().write(...frames));

export const field = (): HTMLElement => screen.getByRole('textbox');

export const type = (text: string): void => {
  fireEvent.change(field(), { target: { value: text } });
};

export const submit = (): void => {
  fireEvent.click(screen.getByRole('button', { name: 'com_nav_send_message' }));
};

export const asked = (conversationId: string): TurnPrompt => ({
  ...prompt,
  messageId: 'asked',
  conversationId,
  text: SECRET,
});

export const runs = (conversationId: string): Record<string, unknown> => ({
  created: true,
  message: asked(conversationId),
  turn: { responseMessageId: 'answer-2' },
});

export const final = (
  conversationId: string,
  fields: object = {},
  frame: object = {},
): TurnFinal => ({
  final: true,
  conversation: { conversationId },
  requestMessage: asked(conversationId),
  responseMessage: {
    ...reply,
    conversationId,
    messageId: 'answer-2',
    parentMessageId: 'asked',
    text: SECRET,
    ...fields,
  },
  ...frame,
});

export const step: Record<string, unknown> = {
  event: 'on_run_step',
  data: {
    id: 'step',
    runId: 'answer-2',
    index: 0,
    type: 'message_creation',
    stepDetails: { type: 'message_creation', message_creation: { message_id: 'step' } },
    usage: null,
  },
};

export const delta = (text: string): Record<string, unknown> => ({
  event: 'on_message_delta',
  data: { id: 'step', delta: { content: [{ type: 'text', text }] } },
});

/** Sends from the composer and waits for the server to have started the turn. */
export const ask = async (text: string = SECRET): Promise<void> => {
  type(text);
  submit();
  await opened();
};
