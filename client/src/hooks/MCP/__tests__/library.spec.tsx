import React from 'react';
import { RecoilRoot } from 'recoil';
import { App as PreviousApp } from 'mcp-apps-v1/app-with-deps';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ListResourceTemplatesResultSchema } from '@modelcontextprotocol/core';
import { App as CurrentApp } from '@modelcontextprotocol/ext-apps/app-with-deps';
import type { JSONRPCMessage } from '@modelcontextprotocol/client';
import type { UIResource } from 'librechat-data-provider';
import type { MCPAppAction } from '~/hooks/MCP/approval';
import {
  callMCPAppTool,
  readMCPResource,
  listMCPResources,
  MCPAppToolRefusedError,
  listMCPResourceTemplates,
} from '~/utils/mcpApps';
import { useAppBridge } from '~/hooks/MCP/useAppBridge';

/** The library itself on both sides. Only the frame and the requests to LibreChat are stand-ins. */
jest.mock('~/utils/mcpApps', () => ({
  ...jest.requireActual('~/utils/mcpApps'),
  callMCPAppTool: jest.fn(),
  readMCPResource: jest.fn(),
  listMCPResources: jest.fn(),
  listMCPResourceTemplates: jest.fn(),
  validateMCPAppBinding: jest.fn().mockResolvedValue(undefined),
}));

const mockAsk = jest.fn();
jest.mock('~/Providers', () => ({
  useOptionalMessagesOperations: () => ({ ask: mockAsk }),
  useIsMessagesViewReadOnly: () => false,
  useMCPAppsPolicy: () => ({
    enabled: true,
    cspLimits: { maxSourcesPerDirective: 32, maxSerializedLength: 4096 },
  }),
}));

const SANDBOX = 'http://sandbox.localhost:3081';
const LINK = 'https://maps.example';
const resource = {
  resourceId: 'r1',
  uri: 'ui://app/main',
  mimeType: 'text/html;profile=mcp-app',
  text: '<p>saved</p>',
  toolName: 'render',
  serverName: 'demo',
  serverBinding: 'binding',
  csp: { resourceDomains: [LINK] },
} as UIResource;
const tool = { name: 'book', arguments: { room: 'Atlas' } };
const text = (value: string) => ({
  role: 'user' as const,
  content: [{ type: 'text' as const, text: value }],
});
const deny = { content: [], isError: true };

type Ask = (action: MCPAppAction, signal: AbortSignal) => Promise<boolean>;

/** Leaves the question open until it is withdrawn, as the real one does. */
const leaveOpen: Ask = (_action, signal) =>
  new Promise((resolve) => signal.addEventListener('abort', () => resolve(false)));

describe.each([
  ['2.x', CurrentApp],
  ['1.7.5, as saved in older chats', PreviousApp as unknown as typeof CurrentApp],
])('an App with library %s', (_version, App) => {
  const answer = jest.fn<Promise<boolean>, Parameters<Ask>>();
  const onToolRefused = jest.fn();
  let app: InstanceType<typeof CurrentApp>;
  let received: [string, unknown][];
  let unmount: () => void;

  /** Opens the App in a frame, up to where it has its input and its result. */
  const start = async () => {
    received = [];
    answer.mockReset().mockResolvedValue(true);
    onToolRefused.mockReset();
    mockAsk.mockReset();
    jest.mocked(callMCPAppTool).mockReset();

    const iframe = document.createElement('iframe');
    iframe.setAttribute('data-sandbox-url', `${SANDBOX}/api/mcp/sandbox`);
    document.body.appendChild(iframe);
    const frame = iframe.contentWindow!;
    Object.defineProperty(iframe, 'contentWindow', { value: frame });
    const toHost = (data: unknown) =>
      window.dispatchEvent(
        new MessageEvent('message', {
          source: frame,
          origin: SANDBOX,
          data: JSON.parse(JSON.stringify(data)),
        }),
      );
    const view = {
      onmessage: undefined as ((message: JSONRPCMessage) => void) | undefined,
      start: async () => undefined,
      close: async () => undefined,
      send: async (message: unknown) => {
        queueMicrotask(() => toHost(message));
      },
    };
    jest.spyOn(frame, 'postMessage').mockImplementation((message) => {
      const { method, params } = message as { method?: string; params?: { id: string } };
      if (method === 'ui/notifications/sandbox-check-view') {
        const checked = 'ui/notifications/sandbox-view-checked';
        queueMicrotask(() => toHost({ jsonrpc: '2.0', method: checked, params }));
      } else if (!method?.startsWith('ui/notifications/sandbox-')) {
        queueMicrotask(() => view.onmessage?.(JSON.parse(JSON.stringify(message))));
      }
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    ({ unmount } = renderHook(
      () =>
        useAppBridge({
          iframeRef: { current: iframe },
          resource,
          toolArgs: { q: 1 },
          toolResult: { content: [], structuredContent: { rows: 2 } },
          onRequestAction: answer,
          onToolRefused,
          attempt: 0,
          onSizeChanged: jest.fn(),
        }),
      {
        wrapper: ({ children }: { children: React.ReactNode }) => (
          <RecoilRoot>
            <QueryClientProvider client={client}>{children}</QueryClientProvider>
          </RecoilRoot>
        ),
      },
    ));
    await waitFor(() => expect(iframe.src).toContain(SANDBOX));

    app = new App({ name: 'demo', version: '1.0.0' }, {}, { autoResize: false });
    app.ontoolinput = (params) => void received.push(['input', params.arguments]);
    app.ontoolresult = (params) => void received.push(['result', params.structuredContent]);
    await act(async () => {
      await app.connect(view as unknown as Parameters<typeof app.connect>[0]);
    });
    await waitFor(() => expect(received).toHaveLength(2));
  };

  beforeEach(start);

  afterEach(() => {
    unmount();
    document.body.innerHTML = '';
  });

  /** Asks LibreChat for something, withdraws it once `reached`, and returns the signal it had. */
  const withdraw = async (
    request: (options: { signal: AbortSignal }) => Promise<unknown>,
    reached: jest.Mock,
  ): Promise<AbortSignal> => {
    const controller = new AbortController();
    const settled = request({ signal: controller.signal }).catch(() => 'withdrawn');
    await waitFor(() => expect(reached).toHaveBeenCalled());
    const signal: AbortSignal = reached.mock.calls[0].find(
      (value: unknown) => value instanceof AbortSignal,
    );
    expect(signal.aborted).toBe(false);
    controller.abort();
    await expect(settled).resolves.toBe('withdrawn');
    await waitFor(() => expect(signal.aborted).toBe(true));
    return signal;
  };

  it('starts, and gets the input before the result', () => {
    expect(received).toEqual([
      ['input', { q: 1 }],
      ['result', { rows: 2 }],
    ]);
    expect(app.getHostCapabilities()).toMatchObject({ serverTools: {}, message: { text: {} } });
  });

  it('runs a tool only after the person agreed, and gets the whole result', async () => {
    let agree: (agreed: boolean) => void = () => undefined;
    answer.mockReturnValue(new Promise((resolve) => (agree = resolve)));
    const result = { content: [], structuredContent: { ok: true }, own: 'kept' };
    jest.mocked(callMCPAppTool).mockResolvedValue(result);
    const called = app.callServerTool(tool);
    await waitFor(() => expect(answer).toHaveBeenCalledTimes(1));
    expect(answer.mock.calls[0][0]).toEqual({
      kind: 'tool',
      serverName: 'demo',
      toolName: 'book',
      argumentsText: '{"room":"Atlas"}',
    });
    expect(callMCPAppTool).not.toHaveBeenCalled();
    agree(true);
    await expect(called).resolves.toEqual(result);
    expect(jest.mocked(callMCPAppTool).mock.calls[0].slice(0, 4)).toEqual([
      'demo',
      'binding',
      'book',
      { room: 'Atlas' },
    ]);
  });

  it('runs no tool and sends no message that the person declined', async () => {
    answer.mockResolvedValue(false);
    await expect(app.callServerTool(tool)).resolves.toEqual(deny);
    await expect(app.sendMessage(text('Hello'))).resolves.toEqual({ isError: true });
    expect(answer).toHaveBeenCalledTimes(2);
    expect(callMCPAppTool).not.toHaveBeenCalled();
    expect(mockAsk).not.toHaveBeenCalled();
  });

  it('learns why the rules refuse a tool the person agreed to', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const refused = new MCPAppToolRefusedError('Not allowed here');
    jest.mocked(callMCPAppTool).mockRejectedValue(refused);
    await expect(app.callServerTool(tool)).resolves.toEqual({
      content: [{ type: 'text', text: refused.message }],
      isError: true,
    });
    expect(onToolRefused).toHaveBeenCalledWith('book');
  });

  it('takes the question back when it withdraws the call or the message', async () => {
    answer.mockImplementation(leaveOpen);
    await withdraw((options) => app.callServerTool(tool, options), answer);
    answer.mockClear();
    await withdraw((options) => app.sendMessage(text('Hello'), options), answer);
    expect(callMCPAppTool).not.toHaveBeenCalled();
    expect(mockAsk).not.toHaveBeenCalled();
  });

  it('takes the question back when it is closed', async () => {
    answer.mockImplementation(leaveOpen);
    void app.callServerTool(tool).catch(() => undefined);
    await waitFor(() => expect(answer).toHaveBeenCalledTimes(1));
    unmount();
    expect(answer.mock.calls[0][1].aborted).toBe(true);
    await act(async () => undefined);
    expect(callMCPAppTool).not.toHaveBeenCalled();
  });

  it('sends a message the person agreed to', async () => {
    await expect(app.sendMessage(text('Hello'))).resolves.toEqual({});
    expect(answer.mock.calls[0][0]).toEqual({ kind: 'message', serverName: 'demo', text: 'Hello' });
    expect(mockAsk).toHaveBeenCalledWith({ text: 'Hello' }, expect.any(Object));
  });

  it('opens only links to the addresses it declared', async () => {
    const open = jest.spyOn(window, 'open').mockReturnValue(null);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(app.openLink({ url: `${LINK}/atlas` })).resolves.toEqual({});
    await expect(app.openLink({ url: 'https://other.example' })).resolves.toEqual({
      isError: true,
    });
    expect(open.mock.calls.map(([url]) => url)).toEqual([`${LINK}/atlas`]);
  });

  it.each([
    [
      'reading a resource',
      readMCPResource,
      { contents: [{ uri: 'ui://app/a', text: 'a' }] },
      (options?: object) => app.readServerResource({ uri: 'ui://app/a' }, options),
    ],
    [
      'listing resources',
      listMCPResources,
      { resources: [{ uri: 'ui://app/a', name: 'a' }] },
      (options?: object) => app.listServerResources(undefined, options),
    ],
    [
      'listing resource templates',
      listMCPResourceTemplates,
      { resourceTemplates: [{ uriTemplate: 'ui://app/{id}', name: 'a' }] },
      /** An App has no method of its own for this one. */
      (options?: object) =>
        app.request(
          { method: 'resources/templates/list', params: {} },
          ListResourceTemplatesResultSchema,
          options,
        ),
    ],
  ])('passes %s on, and stops it when withdrawn', async (_name, request, result, send) => {
    const sent = request as unknown as jest.Mock;
    sent.mockReset().mockResolvedValueOnce(result);
    await expect(send()).resolves.toEqual(result);
    sent.mockReset().mockReturnValue(new Promise(() => undefined));
    await withdraw(send, sent);
  });
});
