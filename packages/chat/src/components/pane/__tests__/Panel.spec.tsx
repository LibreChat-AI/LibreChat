/**
 * @jest-environment jsdom
 */
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { TMessage } from 'librechat-data-provider';
import type { ChatPanelProps } from '../Panel';
import { fernleafTheme } from '../../../__fixtures__/theme';
import { ChatPanel } from '../Panel';

type Gallery = { conversationId: string; title: string; messages: TMessage[] };

/** The conversation the packed example draws too: a prompt, a completed query and a table. */
const gallery: Gallery = JSON.parse(
  readFileSync(join(__dirname, '../../../__fixtures__/gallery.json'), 'utf8'),
);

type Route = { status?: number; body: unknown };

/** Answers the panel's reads the way a LibreChat server would, from the routes a test names. */
function serve(overrides: Record<string, Route> = {}) {
  const routes: Record<string, Route> = {
    '/api/config': { body: {} },
    '/api/convos': {
      body: {
        conversations: [{ conversationId: gallery.conversationId, title: gallery.title }],
        nextCursor: null,
      },
    },
    '/api/agents': {
      body: { data: [{ id: 'fixture-agent', name: 'Sales analyst' }], has_more: false },
    },
    [`/api/messages/${gallery.conversationId}`]: { body: gallery.messages },
    [`/api/agents/chat/status/${gallery.conversationId}`]: { body: { active: false } },
    ...overrides,
  };
  const fetch = jest.fn(async (input: string) => {
    const route = routes[new URL(input).pathname];
    const status = route?.status ?? (route ? 200 : 404);
    return {
      ok: status < 400,
      status,
      headers: new Headers(),
      json: async () => route?.body ?? {},
    };
  });
  Object.defineProperty(globalThis, 'fetch', { value: fetch, configurable: true });
  return fetch;
}

function mount(props: Partial<ChatPanelProps> = {}) {
  return render(
    <div style={{ height: 600 }}>
      <ChatPanel
        baseUrl="https://chat.example"
        sessionKey="session"
        headers={() => ({ Authorization: 'Bearer token' })}
        {...props}
      />
    </div>,
  );
}

/** React Query retries a failed read three times, backing off for about seven seconds. */
const RETRIES = 10_000;
jest.setTimeout(RETRIES * 2);

const root = () => document.querySelector('.librechat') as HTMLElement;

async function openGallery() {
  fireEvent.click(await screen.findByRole('button', { name: gallery.title }));
  await screen.findByText('Which regions grew fastest last quarter?');
}

beforeEach(() => {
  localStorage.clear();
  serve();
});

describe('ChatPanel', () => {
  it('draws each message as LibreChat row with its author', async () => {
    mount();
    await openGallery();
    const rows = document.querySelectorAll('.message-render');
    expect(rows).toHaveLength(2);
    const [prompt, reply] = Array.from(rows, (row) => within(row as HTMLElement));
    expect(prompt.getByTestId('message-body')).toHaveClass('bg-surface-user-message');
    expect(prompt.getByRole('heading')).toHaveTextContent('com_user_message');
    expect(reply.getByRole('heading')).toHaveTextContent('Sales analyst');
    expect(reply.getByTestId('message-body')).not.toHaveClass('bg-surface-user-message');
    expect(document.querySelector('select')).toBeNull();
  });

  it('draws the completed tool call, the reply text and the result table', async () => {
    mount();
    await openGallery();
    expect(screen.getAllByText('com_ui_completed_function')[0]).toBeVisible();
    expect(screen.getByText("I'll query last quarter's revenue by region.")).toBeInTheDocument();
    const table = await screen.findByRole('table');
    expect(within(table).getAllByRole('row')).toHaveLength(5);
    expect(within(table).getByText('North')).toBeInTheDocument();
  });

  it('lays the transcript out in the chat pane, above the composer band', async () => {
    mount();
    await openGallery();
    const pane = document.querySelector('[data-chat-pane="0"]') as HTMLElement;
    expect(pane).toContainElement(document.querySelector('.message-render') as HTMLElement);
    const band = pane.querySelector('[data-composer-band]') as HTMLElement;
    expect(within(band).getByRole('textbox', { name: 'com_ui_message_input' })).toBeVisible();
  });

  it('picks the agent from a menu and keeps the composer closed until then', async () => {
    mount();
    const send = () => screen.getByRole('button', { name: 'com_nav_send_message' });
    fireEvent.change(screen.getByRole('textbox', { name: 'com_ui_message_input' }), {
      target: { value: 'Hello' },
    });
    expect(send()).toBeDisabled();
    const picker = screen.getByTestId('chat-agent-picker');
    expect(picker).toHaveAccessibleName('com_ui_select_agent');
    fireEvent.click(picker);
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Sales analyst' }));
    await waitFor(() => expect(picker).toHaveAccessibleName('com_ui_select_agent, Sales analyst'));
    expect(send()).toBeEnabled();
  });

  it('shows a failed agent list in the menu with a retry', async () => {
    const fetch = serve({ '/api/agents': { status: 500, body: {} } });
    mount();
    fireEvent.click(screen.getByTestId('chat-agent-picker'));
    expect(
      await screen.findByRole(
        'menuitem',
        { name: 'com_ui_agents_load_error' },
        { timeout: RETRIES },
      ),
    ).toBeVisible();
    serve();
    fireEvent.click(screen.getByRole('menuitem', { name: 'com_ui_retry' }));
    expect(await screen.findByRole('menuitemradio', { name: 'Sales analyst' })).toBeVisible();
    expect(fetch).toHaveBeenCalled();
  });

  it('offers the next page of agents below a divider', async () => {
    const fetch = serve({
      '/api/agents': {
        body: {
          data: [{ id: 'fixture-agent', name: 'Sales analyst' }],
          has_more: true,
          after: 'a',
        },
      },
    });
    mount();
    fireEvent.click(screen.getByTestId('chat-agent-picker'));
    const more = await screen.findByRole('menuitem', { name: 'com_ui_load_more' });
    expect(screen.getByRole('separator')).toBeInTheDocument();
    const reads = () =>
      fetch.mock.calls.filter(([url]) => new URL(url).pathname === '/api/agents').length;
    const before = reads();
    fireEvent.click(more);
    await waitFor(() => expect(reads()).toBe(before + 1));
  });

  it("draws a reply's stored files, and a prompt's once", async () => {
    const file = (name: string) => ({ file_id: name, filename: name, type: 'text/plain' });
    const [prompt, reply] = gallery.messages;
    serve({
      [`/api/messages/${gallery.conversationId}`]: {
        body: [
          { ...prompt, files: [file('brief.txt')] },
          {
            ...reply,
            content: undefined,
            text: 'See the attached sheet.',
            files: [file('sheet.txt')],
          },
        ],
      },
    });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: gallery.title }));
    await screen.findByText('See the attached sheet.');
    expect(screen.getAllByRole('button', { name: /sheet\.txt/ })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: /brief\.txt/ })).toHaveLength(1);
  });

  it("resolves a text-only reply's images against its attachments", async () => {
    const [prompt, reply] = gallery.messages;
    serve({
      [`/api/messages/${gallery.conversationId}`]: {
        body: [
          prompt,
          {
            ...reply,
            content: undefined,
            text: 'Here is the chart: ![Chart](chart.png)',
            attachments: [
              {
                file_id: 'chart',
                filename: 'chart.png',
                filepath: '/images/owner/chart.png',
                type: 'image/png',
                messageId: reply.messageId,
                toolCallId: 'call',
              },
            ],
          },
        ],
      },
    });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: gallery.title }));
    const image = await screen.findByRole('img', { name: 'Chart' });
    expect(image).toHaveAttribute('src', 'https://chat.example/images/owner/chart.png');
  });

  it('says the agent list is empty', async () => {
    serve({ '/api/agents': { body: { data: [], has_more: false } } });
    mount();
    fireEvent.click(screen.getByTestId('chat-agent-picker'));
    expect(
      await screen.findByRole('menuitem', { name: 'com_agents_empty_state_heading' }),
    ).toBeVisible();
  });

  it('shows a conversation that failed to load with a retry, under the header', async () => {
    serve({ [`/api/messages/${gallery.conversationId}`]: { status: 500, body: {} } });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: gallery.title }));
    expect(await screen.findByRole('alert', {}, { timeout: RETRIES })).toHaveTextContent(
      'com_ui_conversation_load_error',
    );
    expect(screen.getByRole('button', { name: 'com_ui_retry' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'com_ui_new_chat' })).toBeVisible();
  });

  it('starts a new chat on the welcome layout', async () => {
    mount();
    await openGallery();
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_new_chat' }));
    await waitFor(() => expect(document.querySelector('.message-render')).toBeNull());
    expect(screen.getByRole('textbox', { name: 'com_ui_message_input' })).toBeVisible();
  });

  it("shows the host's hint in the empty message field, and none without one", async () => {
    const { unmount } = mount();
    const field = () => screen.findByRole('textbox', { name: 'com_ui_message_input' });
    expect(await field()).not.toHaveAttribute('placeholder');
    unmount();
    mount({ placeholder: 'Ask anything, use @ for context' });
    expect(await field()).toHaveAttribute('placeholder', 'Ask anything, use @ for context');
  });
});

describe('ChatPanel theme', () => {
  it('draws light when asked, whatever the OS prefers', async () => {
    const matchMedia = jest.spyOn(window, 'matchMedia').mockImplementation(
      (media) =>
        ({
          matches: media === '(prefers-color-scheme: dark)',
          media,
          onchange: null,
          addListener() {},
          removeListener() {},
          addEventListener() {},
          removeEventListener() {},
          dispatchEvent: () => false,
        }) satisfies MediaQueryList,
    );
    const { rerender } = mount({ mode: 'light' });
    await waitFor(() => expect(root()).toHaveClass('light'));
    expect(root()).not.toHaveClass('dark');

    rerender(
      <div style={{ height: 600 }}>
        <ChatPanel
          baseUrl="https://chat.example"
          sessionKey="session"
          headers={() => ({ Authorization: 'Bearer token' })}
        />
      </div>,
    );
    await waitFor(() => expect(root()).toHaveClass('dark'));
    matchMedia.mockRestore();
  });

  it('applies a host theme to the chat root only', async () => {
    mount({ theme: fernleafTheme, mode: 'dark' });
    await openGallery();
    await waitFor(() => expect(root()).toHaveAttribute('data-theme', 'fernleaf'));
    expect(root()).toHaveClass('dark');
    expect(root().style.getPropertyValue('--surface-canvas')).toBe('12 26 17');
    expect(root().style.getPropertyValue('--theme-radius-lg')).toBe('0.125rem');
    expect(document.documentElement.getAttribute('style')).toBeNull();
    expect(document.documentElement).not.toHaveClass('dark');
    expect(localStorage.length).toBe(0);
  });

  it('follows a theme prop that changes without remounting the transcript', async () => {
    const { rerender } = mount({ mode: 'light' });
    await openGallery();
    const row = document.querySelector('.message-render');
    rerender(
      <div style={{ height: 600 }}>
        <ChatPanel
          baseUrl="https://chat.example"
          sessionKey="session"
          headers={() => ({ Authorization: 'Bearer token' })}
          mode="light"
          theme={fernleafTheme}
        />
      </div>,
    );
    await waitFor(() =>
      expect(root().style.getPropertyValue('--surface-canvas')).toBe('241 247 242'),
    );
    expect(document.querySelector('.message-render')).toBe(row);
    await act(async () => undefined);
  });
});
