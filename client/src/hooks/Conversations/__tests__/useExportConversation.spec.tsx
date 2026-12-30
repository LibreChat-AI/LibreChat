import { Provider } from 'jotai';
import download from 'downloadjs';
import exportFromJSON from 'export-from-json';
import { act, renderHook } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Constants, ContentTypes, EModelEndpoint, QueryKeys } from 'librechat-data-provider';
import type { TConversation, TMessage } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import useExportConversation from '../useExportConversation';

const mockGetMessages = jest.fn();
const mockShowToast = jest.fn();
const mockCaptureScreenshot = jest.fn();
const mockScreenshotRef = { current: document.createElement('div') };

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getMessagesByConvoId: (...args: unknown[]) => mockGetMessages(...args),
    },
  };
});
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockShowToast }),
}));
jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('~/hooks/ScreenshotContext', () => ({
  useScreenshot: () => ({
    captureScreenshot: mockCaptureScreenshot,
    screenshotTargetRef: mockScreenshotRef,
  }),
  ScreenshotLimitError: class ScreenshotLimitError extends Error {},
  ScreenshotTargetError: class ScreenshotTargetError extends Error {},
}));
jest.mock('downloadjs', () => jest.fn());
jest.mock('export-from-json', () =>
  Object.assign(jest.fn(), { types: { csv: 'csv', txt: 'txt' } }),
);

const conversationId = '11111111-1111-4111-8111-111111111111';
const conversation = { conversationId, title: 'Protected chat' } as TConversation;
const submitted = {
  conversationId,
  messageId: 'user-1',
  parentMessageId: Constants.NO_PARENT,
  isCreatedByUser: true,
  clientTimestamp: '2026-09-28T15:00:00',
  text: 'Email alice@example.com',
} as TMessage;
const canonical = {
  ...submitted,
  text: 'Email [EMAIL_1_revision]',
  privacyRevision: 'revision',
} as TMessage;

function setup(
  type: string,
  pending: TMessage[] = [submitted],
  options: { saved?: TConversation; includeOptions?: boolean } = {},
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData([QueryKeys.messages, conversationId], pending);
  const hook = renderHook(
    () =>
      useExportConversation({
        conversation: options.saved ?? conversation,
        filename: 'protected',
        type,
        includeOptions: options.includeOptions ?? false,
        exportBranches: false,
        recursive: false,
      }),
    {
      wrapper: function Wrapper({ children }: { children: ReactNode }) {
        return (
          <MemoryRouter initialEntries={[`/c/${conversationId}`]}>
            <QueryClientProvider client={queryClient}>
              <Provider>
                <Routes>
                  <Route path="/c/:conversationId" element={children} />
                </Routes>
              </Provider>
            </QueryClientProvider>
          </MemoryRouter>
        );
      },
    },
  );
  return { ...hook, queryClient };
}

async function readBlob(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockScreenshotRef.current.dataset.conversationId = conversationId;
  document.body.append(mockScreenshotRef.current);
});

it.each(['json', 'markdown', 'text'])('records the UTC timestamp in %s exports', async (type) => {
  const timestamp = '2026-12-16T15:43:18.000Z';
  mockGetMessages.mockResolvedValueOnce([canonical]);
  const { result } = setup(type);
  jest.useFakeTimers({ now: new Date(timestamp) });
  try {
    await act(async () => {
      await result.current.exportConversation();
    });
  } finally {
    jest.useRealTimers();
  }
  if (type === 'json') {
    const saved = await readBlob(jest.mocked(download).mock.calls[0][0] as Blob);
    expect(JSON.parse(saved).exportAt).toBe(timestamp);
  } else {
    expect(jest.mocked(exportFromJSON).mock.calls[0][0].data).toContain(`exportAt: ${timestamp}\n`);
  }
});

it('exports the configured Google options for a custom endpoint', async () => {
  const options = { topK: 17, maxOutputTokens: 8192 };
  const saved = {
    ...conversation,
    endpoint: 'Gateway' as EModelEndpoint,
    endpointType: EModelEndpoint.custom,
    model: 'gemini-2.5-pro',
    ...options,
  };
  mockGetMessages.mockResolvedValueOnce([canonical]);
  const { result, queryClient } = setup('json', [submitted], { saved, includeOptions: true });
  queryClient.setQueryData([QueryKeys.endpoints], {
    Gateway: { customParams: { defaultParamsEndpoint: EModelEndpoint.google } },
  });

  await act(async () => {
    await result.current.exportConversation();
  });
  const file = await readBlob(jest.mocked(download).mock.calls[0][0] as Blob);
  expect(JSON.parse(file).options).toMatchObject(options);
});

it('exports acknowledged canonical text rather than a pending private cache value', async () => {
  mockGetMessages.mockResolvedValueOnce([canonical]);
  const { result } = setup('json');
  await act(async () => {
    await result.current.exportConversation();
  });
  expect(mockGetMessages).toHaveBeenCalledWith(conversationId);
  const saved = (download as jest.Mock).mock.calls[0]?.[0] as Blob;
  expect(saved).toBeInstanceOf(Blob);
  const fileText = await readBlob(saved);
  expect(fileText).toContain(canonical.text);
  expect(fileText).not.toContain('alice@example.com');
  expect(mockShowToast).not.toHaveBeenCalled();
});

it.each(['csv', 'markdown', 'text'])(
  'uses the canonical server response for %s exports',
  async (type) => {
    mockGetMessages.mockResolvedValueOnce([canonical]);
    const { result } = setup(type);
    await act(async () => {
      await result.current.exportConversation();
    });
    expect(mockGetMessages).toHaveBeenCalledWith(conversationId);
    expect(exportFromJSON).toHaveBeenCalledTimes(1);
    const payload = JSON.stringify(jest.mocked(exportFromJSON).mock.calls[0][0]);
    expect(payload).toContain(canonical.text);
    expect(payload).not.toContain('alice@example.com');
  },
);

it('exports assistant content parts in the CSV text column when message.text is empty', async () => {
  const userMessage = {
    conversationId,
    messageId: 'user-1',
    parentMessageId: Constants.NO_PARENT,
    isCreatedByUser: true,
    sender: 'User',
    text: 'Hello there',
  } as TMessage;
  const assistantMessage = {
    conversationId,
    messageId: 'assistant-1',
    parentMessageId: 'user-1',
    isCreatedByUser: false,
    sender: 'FakeLocal',
    text: '',
    content: [{ type: ContentTypes.TEXT, text: 'Echo: Hello there' }],
  } as TMessage;

  mockGetMessages.mockResolvedValueOnce([userMessage, assistantMessage]);
  const { result } = setup('csv', [userMessage, assistantMessage]);
  await act(async () => {
    await result.current.exportConversation();
  });

  expect(exportFromJSON).toHaveBeenCalledTimes(1);
  const exportArgs = jest.mocked(exportFromJSON).mock.calls[0][0] as {
    data: Array<Partial<TMessage>>;
  };
  expect(exportArgs.data).toHaveLength(2);
  expect(exportArgs.data[0].text).toBe('Hello there');
  expect(exportArgs.data[1].text).toBe('Echo: Hello there');
  // Original message object should not be mutated
  expect(assistantMessage.text).toBe('');
});

it.each([
  ['json', 'assistants', null],
  ['markdown', 'azureAssistants', null],
  ['text', EModelEndpoint.openAI, 'azureAssistants'],
] as const)(
  'preserves retired endpoint settings in %s without exporting internal fields',
  async (type, endpoint, endpointType) => {
    const settings = {
      endpoint,
      endpointType,
      model: 'historical-model',
      instructions: 'Historical instructions',
      promptPrefix: 'Historical prefix',
    };
    const saved = { ...conversation, ...settings, user: 'internal-owner', key: 'private-key' };
    mockGetMessages.mockResolvedValueOnce([canonical]);
    const { result } = setup(type, [submitted], { saved, includeOptions: true });
    await act(async () => {
      await result.current.exportConversation();
    });
    const output =
      type === 'json'
        ? await readBlob(jest.mocked(download).mock.calls[0][0] as Blob)
        : String(jest.mocked(exportFromJSON).mock.calls[0][0].data);
    if (type === 'json') {
      expect(JSON.parse(output).options).toMatchObject(settings);
    } else {
      expect(output).toContain(`model: ${settings.model}`);
      expect(output).toContain(`instructions: ${settings.instructions}`);
      expect(output).toContain(`promptPrefix: ${settings.promptPrefix}`);
    }
    expect(output).not.toContain('internal-owner');
    expect(output).not.toContain('private-key');
  },
);

it('does not fall back to the unfiltered cache when the canonical read fails', async () => {
  mockGetMessages.mockRejectedValueOnce(new Error('Temporary outage'));
  const { result } = setup('json');
  await act(async () => {
    await result.current.exportConversation();
  });
  expect(download).not.toHaveBeenCalled();
  expect(mockShowToast).toHaveBeenCalledWith(
    expect.objectContaining({ message: 'com_nav_export_unavailable' }),
  );
});

it('does not download a screenshot when a protected row arrives during capture', async () => {
  const clean = { ...canonical, privacyRevision: undefined, createdAt: '2026-09-28T15:00:01' };
  let finish!: (result: Blob) => void;
  mockCaptureScreenshot.mockReturnValueOnce(
    new Promise<Blob>((resolve) => {
      finish = resolve;
    }),
  );
  const { result, queryClient } = setup('screenshot', [clean]);
  const exportAction = result.current.exportConversation();
  expect(mockCaptureScreenshot).toHaveBeenCalledTimes(1);
  act(() => queryClient.setQueryData([QueryKeys.messages, conversationId], [canonical]));
  finish(new Blob(['captured original'], { type: 'image/png' }));
  await act(async () => {
    await exportAction;
  });
  expect(download).not.toHaveBeenCalled();
  expect(mockShowToast).toHaveBeenCalledWith(
    expect.objectContaining({ message: 'com_nav_export_screenshot_private_text' }),
  );
});

it.each([
  { kind: 'unsent', message: submitted },
  { kind: 'protected', message: canonical },
])('does not screenshot $kind text', async ({ message }) => {
  const { result } = setup('screenshot', [message]);
  await act(async () => {
    await result.current.exportConversation();
  });
  expect(mockCaptureScreenshot).not.toHaveBeenCalled();
  expect(download).not.toHaveBeenCalled();
  expect(mockShowToast).toHaveBeenCalledWith(
    expect.objectContaining({ message: 'com_nav_export_screenshot_private_text' }),
  );
});

describe('when an export helper chunk cannot load', () => {
  let recover: jest.Mock;

  beforeEach(() => {
    recover = jest.fn(() => false);
    window.__lcRecoverStaleAssets = recover;
    jest.resetModules();
    jest.doMock('downloadjs', () => {
      throw new TypeError('Failed to fetch dynamically imported module: /assets/export-old.js');
    });
    jest.doMock('export-from-json', () => {
      throw new TypeError('Failed to fetch dynamically imported module: /assets/export-old.js');
    });
  });

  afterEach(() => {
    delete window.__lcRecoverStaleAssets;
    jest.doMock('downloadjs', () => download);
    jest.doMock('export-from-json', () => exportFromJSON);
  });

  it.each(['json', 'csv', 'markdown', 'text'])(
    'tells the user a %s export is unavailable and asks for stale-asset recovery',
    async (type) => {
      mockGetMessages.mockResolvedValueOnce([canonical]);
      const { result } = setup(type);
      await act(async () => {
        await result.current.exportConversation();
      });
      expect(mockShowToast).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'com_nav_export_unavailable' }),
      );
      expect(recover).toHaveBeenCalledTimes(1);
      expect(download).not.toHaveBeenCalled();
      expect(exportFromJSON).not.toHaveBeenCalled();
    },
  );
});
