import React, { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { QueryKeys, EModelEndpoint, tConvoUpdateSchema } from 'librechat-data-provider';
import type { TConversation, TStartupConfig, TEndpointsConfig } from 'librechat-data-provider';
import { render, screen, fireEvent, waitFor } from 'test/layout-test-utils';
import { startupConfigKey } from '~/data-provider/Endpoints/queries';
import AnnouncerContext from '~/Providers/AnnouncerContext';
import { ChatContext } from '~/Providers';
import Parameters from '../Panel';

const saved = { thinking: false, thinkingBudget: 4096, temperature: 0.7, topP: 0.9, topK: 40 };

function setup(
  endpoint: string,
  model: string,
  startupConfig: Partial<TStartupConfig> = {},
  restored?: TConversation,
  config: TEndpointsConfig = {},
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const endpoints: TEndpointsConfig = {
    ...config,
    'custom-anthropic': {
      order: 0,
      type: EModelEndpoint.custom,
      customParams: { defaultParamsEndpoint: EModelEndpoint.anthropic },
    },
  };
  queryClient.setQueryData([QueryKeys.endpoints], endpoints);
  queryClient.setQueryData(startupConfigKey(false), startupConfig);

  function Conversation() {
    const [conversation, setConversation] = useState<TConversation | null>(
      restored ??
        ({
          ...saved,
          endpoint,
          model,
          conversationId: 'saved-conversation',
        } as TConversation),
    );
    const value = { conversation, setConversation, preset: null } as React.ContextType<
      typeof ChatContext
    >;
    return (
      <QueryClientProvider client={queryClient}>
        <ChatContext.Provider value={value}>
          <button
            onClick={() =>
              setConversation((prev) => ({ ...prev, model: `${model}-5` }) as TConversation)
            }
          >
            {'Select Opus 5.5'}
          </button>
          <button onClick={() => setConversation((prev) => ({ ...prev, model }) as TConversation)}>
            {'Select Opus 5'}
          </button>
          <output data-testid="conversation">{JSON.stringify(conversation)}</output>
          <AnnouncerContext.Provider
            value={{ announcePolite: jest.fn(), announceAssertive: jest.fn() }}
          >
            <Parameters />
          </AnnouncerContext.Provider>
        </ChatContext.Provider>
      </QueryClientProvider>
    );
  }
  return render(<Conversation />);
}

const readConversation = (): TConversation =>
  JSON.parse(screen.getByTestId('conversation').textContent ?? '{}');

describe.each([
  [EModelEndpoint.anthropic, 'claude-opus-5'],
  [EModelEndpoint.bedrock, 'global.anthropic.claude-opus-5'],
  ['custom-anthropic', 'claude-opus-5'],
])('%s conversation parameters', (endpoint, model) => {
  it('preserves hidden settings through the pruning effect and preset serialization', async () => {
    const { unmount } = setup(endpoint, model);
    expect(screen.getByRole('switch', { name: 'Thinking' })).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Select Opus 5.5' }));
    expect(screen.queryByRole('switch', { name: 'Thinking' })).not.toBeInTheDocument();
    for (const label of ['Thinking budget', 'Temperature', 'Top P', 'Top K']) {
      expect(screen.queryAllByLabelText(label)).toHaveLength(0);
    }
    await waitFor(() => expect(readConversation()).toMatchObject(saved));
    const restored = tConvoUpdateSchema.parse(
      JSON.parse(JSON.stringify(readConversation())),
    ) as TConversation;
    expect(restored).toMatchObject(saved);
    unmount();
    setup(endpoint, model, {}, restored);
    expect(screen.queryByRole('switch', { name: 'Thinking' })).not.toBeInTheDocument();
    expect(readConversation()).toMatchObject(saved);

    fireEvent.click(screen.getByRole('button', { name: 'Select Opus 5' }));
    expect(screen.getByRole('switch', { name: 'Thinking' })).not.toBeChecked();
    expect(screen.getByRole('slider', { name: 'Temperature' })).toHaveAttribute(
      'aria-valuenow',
      '0.7',
    );
    expect(readConversation()).toMatchObject(saved);
  });

  it('still clears hidden values on an explicit reset', () => {
    setup(endpoint, model);
    fireEvent.click(screen.getByRole('button', { name: 'Select Opus 5.5' }));
    fireEvent.click(screen.getByRole('button', { name: /Reset Model Parameters/i }));
    for (const key of Object.keys(saved)) {
      expect(readConversation()).not.toHaveProperty(key);
    }
    expect(readConversation()).toMatchObject({ endpoint, model: `${model}-5` });
  });

  it('still removes a hidden setting explicitly dropped by the administrator', async () => {
    setup(endpoint, model, {
      endpointsDropParamsMap: { [endpoint]: { [`${model}-5`]: ['temperature'] } },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Select Opus 5.5' }));
    await waitFor(() => expect(readConversation()).not.toHaveProperty('temperature'));
    expect(readConversation()).toMatchObject({
      thinking: false,
      thinkingBudget: 4096,
      topP: 0.9,
      topK: 40,
    });
  });
});

it('recomputes Responses routing when the conversation web-search switch changes', () => {
  const endpoint = EModelEndpoint.openAI;
  const model = 'gpt-6-sol';
  setup(
    endpoint,
    model,
    {},
    {
      conversationId: 'saved-conversation',
      endpoint,
      model,
      useResponsesApi: true,
    } as TConversation,
    {
      [endpoint]: {
        order: 0,
        responsesApiRouting: {
          [model]: {
            default: true,
            on: true,
            off: false,
            withWebSearch: { default: false, on: false, off: false },
          },
        },
      },
    },
  );
  const responses = screen.getByRole('switch', { name: 'Use Responses API' });
  const search = screen.getByRole('switch', { name: 'Web search' });
  expect(responses).toBeChecked();
  expect(responses).toBeEnabled();
  fireEvent.click(search);
  expect(responses).not.toBeChecked();
  expect(responses).toBeDisabled();
  expect(readConversation()).toMatchObject({ web_search: true, useResponsesApi: true });
  fireEvent.click(search);
  expect(responses).toBeChecked();
  expect(responses).toBeEnabled();
});

const RESPONSES_NOTICE =
  'Web Search switches this endpoint to the Responses API instead of Chat Completions.';

it('shows the Responses API note when web search is enabled on an OpenAI-compatible custom endpoint', () => {
  setup(
    'OVHcloud',
    'qwen3.5-397b',
    {},
    {
      conversationId: 'custom-convo',
      endpoint: 'OVHcloud',
      endpointType: EModelEndpoint.custom,
      model: 'qwen3.5-397b',
    } as unknown as TConversation,
    {
      OVHcloud: { order: 0, type: EModelEndpoint.custom },
    },
  );

  expect(screen.queryByText(RESPONSES_NOTICE)).not.toBeInTheDocument();

  const search = screen.getByRole('switch', { name: 'Web search' });
  fireEvent.click(search);
  expect(screen.getByText(RESPONSES_NOTICE).closest('[role="status"]')).toBeInTheDocument();

  const responses = screen.getByRole('switch', { name: 'Use Responses API' });
  fireEvent.click(responses);
  expect(screen.queryByText(RESPONSES_NOTICE)).not.toBeInTheDocument();

  fireEvent.click(responses);
  expect(screen.queryByText(RESPONSES_NOTICE)).not.toBeInTheDocument();
});

it.each([
  ['openAI', EModelEndpoint.openAI, undefined, {}, undefined],
  ['OpenRouter', EModelEndpoint.custom, { defaultParamsEndpoint: 'openrouter' }, {}, undefined],
  [
    'OVHcloud-dropped',
    EModelEndpoint.custom,
    undefined,
    { endpointsDropParamsMap: { 'OVHcloud-dropped': ['useResponsesApi'] } },
    undefined,
  ],
  ['OVHcloud-server-opt-out', EModelEndpoint.custom, undefined, {}, false],
])(
  'does not show the custom Responses API note for %s',
  (endpoint, endpointType, customParams, startupConfig, webSearchResponsesApi) => {
    setup(
      endpoint,
      'test-model',
      startupConfig,
      {
        conversationId: 'other-convo',
        endpoint,
        endpointType,
        model: 'test-model',
        web_search: true,
      } as TConversation,
      endpointType === EModelEndpoint.custom
        ? {
            [endpoint]: {
              order: 0,
              type: EModelEndpoint.custom,
              customParams,
              ...(webSearchResponsesApi != null ? { webSearchResponsesApi } : {}),
            },
          }
        : {},
    );

    expect(screen.queryByText(RESPONSES_NOTICE)).not.toBeInTheDocument();
  },
);
