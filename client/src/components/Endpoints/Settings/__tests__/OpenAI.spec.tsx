import React, { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { EModelEndpoint, ReasoningEffort, QueryKeys } from 'librechat-data-provider';
import type { TSetOption } from 'librechat-data-provider';
import type { TModelSelectProps } from '~/common';
import {
  pruneAgentModelParameters,
  resolveAgentParameterSettings,
} from '~/components/SidePanel/Agents/parameters';
import { render, screen, fireEvent, waitFor } from 'test/layout-test-utils';
import { startupConfigKey } from '~/data-provider/Endpoints/queries';
import { ChatContext } from '~/Providers';
import OpenAISettings from '../OpenAI';

const createQueryClient = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(startupConfigKey(false), {});
  return client;
};

const context = { preset: null } as React.ContextType<typeof ChatContext>;
describe.each([EModelEndpoint.openAI, EModelEndpoint.azureOpenAI])(
  '%s Sol/Luna settings',
  (endpoint) => {
    it.each(['gpt-6-sol', 'gpt-6-luna'])(
      'preserves stored effort when switching to %s and back',
      async (model) => {
        const commit = jest.fn();
        const setOption: TSetOption = jest.fn(() => commit);
        const saved = {
          endpoint,
          model: 'gpt-5.6',
          reasoning_effort: ReasoningEffort.minimal,
          temperature: 0.7,
        } as TModelSelectProps['conversation'];
        const queryClient = createQueryClient();
        queryClient.setQueryData([QueryKeys.endpoints], {});
        const view = (model: string) => (
          <QueryClientProvider client={queryClient}>
            <ChatContext.Provider value={context}>
              <OpenAISettings
                conversation={{ ...saved, model } as TModelSelectProps['conversation']}
                setOption={setOption}
                models={['gpt-5.6', model]}
              />
            </ChatContext.Provider>
          </QueryClientProvider>
        );
        const { rerender } = render(view('gpt-5.6'));
        const slider = () => screen.getByRole('slider', { name: 'Reasoning effort' });
        expect(slider()).toHaveAttribute('aria-valuemax', '7');
        rerender(view(model));
        expect(slider()).toHaveAttribute('aria-valuemax', '6');
        expect(saved?.reasoning_effort).toBe(ReasoningEffort.minimal);
        fireEvent.keyDown(slider(), { key: 'End' });
        await waitFor(() => expect(commit).toHaveBeenLastCalledWith(ReasoningEffort.max));
        expect(setOption).toHaveBeenCalledWith('reasoning_effort');
        rerender(view('gpt-5.6'));
        expect(slider()).toHaveAttribute('aria-valuemax', '7');
        expect(saved?.temperature).toBe(0.7);
      },
    );
    it.each(['gpt-6-sol', 'gpt-6-luna'])(
      'shows effective Responses routing for unset %s while preserving explicit false',
      (model) => {
        const setOption: TSetOption = jest.fn(() => jest.fn());
        const queryClient = createQueryClient();
        queryClient.setQueryData([QueryKeys.endpoints], {
          [endpoint]: { responsesApiRouting: { [model]: { default: true, on: true, off: false } } },
        });
        const view = (useResponsesApi?: boolean) => (
          <QueryClientProvider client={queryClient}>
            <ChatContext.Provider value={context}>
              <OpenAISettings
                conversation={
                  { endpoint, model, useResponsesApi } as TModelSelectProps['conversation']
                }
                setOption={setOption}
                models={[model]}
              />
            </ChatContext.Provider>
          </QueryClientProvider>
        );
        const { rerender } = render(view());
        expect(screen.getByRole('switch', { name: 'Use Responses API' })).toBeChecked();
        rerender(view(false));
        expect(screen.getByRole('switch', { name: 'Use Responses API' })).not.toBeChecked();
      },
    );

    it('updates the routing switch from the unsaved web-search setting', () => {
      const model = 'gpt-6-sol';
      const queryClient = createQueryClient();
      queryClient.setQueryData([QueryKeys.endpoints], {
        [endpoint]: {
          responsesApiRouting: {
            [model]: {
              default: false,
              on: true,
              off: false,
              withWebSearch: { default: true, on: false, off: true },
            },
          },
        },
      });

      function Draft() {
        const [conversation, setConversation] = useState({ endpoint, model, web_search: false });
        return (
          <OpenAISettings
            conversation={conversation as TModelSelectProps['conversation']}
            setOption={(key) => (value) => setConversation((prev) => ({ ...prev, [key]: value }))}
            models={[model]}
          />
        );
      }

      render(
        <QueryClientProvider client={queryClient}>
          <ChatContext.Provider value={context}>
            <Draft />
          </ChatContext.Provider>
        </QueryClientProvider>,
      );
      const responses = screen.getByRole('switch', { name: 'Use Responses API' });
      const search = screen.getByRole('switch', { name: 'Web search' });
      expect(responses).not.toBeChecked();
      expect(responses).toBeEnabled();
      fireEvent.click(search);
      expect(responses).toBeChecked();
      expect(responses).toBeEnabled();
      fireEvent.click(search);
      expect(responses).not.toBeChecked();
      expect(responses).toBeEnabled();
    });

    it.each([false, true])(
      'displays an admin-forced route %s without replacing a saved opposite toggle',
      (effective) => {
        const queryClient = createQueryClient();
        const model = 'gpt-6-sol';
        queryClient.setQueryData([QueryKeys.endpoints], {
          [endpoint]: {
            responsesApiRouting: {
              [model]: { default: effective, on: effective, off: effective },
            },
          },
        });
        const setOption: TSetOption = jest.fn(() => jest.fn());
        const conversation = {
          endpoint,
          model,
          useResponsesApi: !effective,
        } as TModelSelectProps['conversation'];
        render(
          <QueryClientProvider client={queryClient}>
            <ChatContext.Provider value={context}>
              <OpenAISettings conversation={conversation} setOption={setOption} models={[model]} />
            </ChatContext.Provider>
          </QueryClientProvider>,
        );
        const toggle = screen.getByRole('switch', { name: 'Use Responses API' });
        expect(toggle).toHaveAttribute('aria-checked', String(effective));
        expect(toggle).toBeDisabled();
        expect(conversation?.useResponsesApi).toBe(!effective);
        expect(setOption).not.toHaveBeenCalled();
      },
    );

    it('keeps unsupported saved effort through the agent pruning boundary', () => {
      const settings = resolveAgentParameterSettings({
        provider: endpoint,
        model: 'gpt-6-sol',
        webSearchAllowed: true,
      });
      const saved = {
        temperature: 0.7,
        maxContextTokens: null,
        max_context_tokens: null,
        max_output_tokens: null,
        top_p: null,
        frequency_penalty: null,
        presence_penalty: null,
        reasoning_effort: ReasoningEffort.minimal,
      };
      expect(pruneAgentModelParameters(saved, settings)).toBe(saved);
      expect(
        settings.visibleParameters.find(({ key }) => key === 'reasoning_effort')?.options,
      ).not.toContain(ReasoningEffort.minimal);
    });
  },
);

it('switches custom preset controls only for a supported parameter set', async () => {
  const client = createQueryClient();
  client.setQueryData([QueryKeys.endpoints], {
    Gateway: { type: EModelEndpoint.custom, customParams: { defaultParamsEndpoint: 'anthropic' } },
    Proxy: {
      type: EModelEndpoint.custom,
      customParams: { defaultParamsEndpoint: 'bedrock-anthropic' },
    },
  });
  const model = 'claude-sonnet-4';
  const view = (endpoint: string) => (
    <QueryClientProvider client={client}>
      <ChatContext.Provider value={context}>
        <OpenAISettings
          conversation={{
            presetId: null,
            endpoint,
            endpointType: EModelEndpoint.custom,
            model,
            thinking: true,
          }}
          setOption={jest.fn(() => jest.fn())}
          models={[model]}
        />
      </ChatContext.Provider>
    </QueryClientProvider>
  );
  const { rerender } = render(view('Gateway'));
  expect(await screen.findByRole('switch', { name: 'Thinking' })).toBeChecked();
  expect(screen.queryByRole('switch', { name: 'Use Responses API' })).not.toBeInTheDocument();

  rerender(view('Proxy'));
  expect(await screen.findByRole('switch', { name: 'Use Responses API' })).toBeInTheDocument();
  expect(screen.queryByRole('switch', { name: 'Thinking' })).not.toBeInTheDocument();
});

describe('OpenRouter custom endpoint effort list', () => {
  const model = 'openai/gpt-6.1-sol';
  const renderSettings = (capabilities?: Record<string, unknown>) => {
    const queryClient = createQueryClient();
    queryClient.setQueryData([QueryKeys.endpoints], {
      OpenRouter: {
        type: EModelEndpoint.custom,
        customParams: { defaultParamsEndpoint: 'openrouter' },
      },
    });
    if (capabilities != null) {
      queryClient.setQueryData([QueryKeys.reasoningCapabilities, 'OpenRouter'], {
        capabilities,
        expiresInMs: 3_600_000,
      });
    }
    const conversation = {
      endpoint: 'OpenRouter',
      endpointType: EModelEndpoint.custom,
      model,
    } as TModelSelectProps['conversation'];
    render(
      <QueryClientProvider client={queryClient}>
        <ChatContext.Provider value={context}>
          <OpenAISettings
            conversation={conversation}
            setOption={jest.fn(() => jest.fn()) as TSetOption}
            models={[model]}
          />
        </ChatContext.Provider>
      </QueryClientProvider>,
    );
    return screen.queryByRole('slider', { name: 'Reasoning effort' });
  };

  it('offers only the efforts the selected model supports', () => {
    const slider = renderSettings({ OpenRouter: { [model]: { efforts: ['low', 'high'] } } });

    expect(slider).toHaveAttribute('aria-valuemax', '2');
  });

  it('hides the effort control while the capabilities are still loading', () => {
    expect(renderSettings()).not.toBeInTheDocument();
  });
});

it('shows the Responses API note for custom OpenAI-compatible presets only when web search switches the API', () => {
  const queryClient = createQueryClient();
  queryClient.setQueryData([QueryKeys.endpoints], {
    OVHcloud: { order: 0, type: EModelEndpoint.custom },
  });

  function PresetDraft() {
    const [conversation, setConversation] = useState({
      endpoint: 'OVHcloud',
      endpointType: EModelEndpoint.custom,
      model: 'qwen3.5-397b',
    });
    return (
      <OpenAISettings
        conversation={conversation as TModelSelectProps['conversation']}
        setOption={(key) => (value) => setConversation((prev) => ({ ...prev, [key]: value }))}
        models={['qwen3.5-397b']}
      />
    );
  }

  render(
    <QueryClientProvider client={queryClient}>
      <ChatContext.Provider value={context}>
        <PresetDraft />
      </ChatContext.Provider>
    </QueryClientProvider>,
  );

  expect(screen.queryByRole('status')).not.toBeInTheDocument();
  const search = screen.getByRole('switch', { name: 'Web search' });
  search.focus();
  fireEvent.click(search);
  expect(screen.getByRole('status')).toHaveTextContent(
    'Web Search switches this endpoint to the Responses API instead of Chat Completions.',
  );
  expect(screen.getByRole('switch', { name: 'Web search' })).toBe(search);
  expect(document.activeElement).toBe(search);
  fireEvent.click(screen.getByRole('switch', { name: 'Use Responses API' }));
  expect(screen.queryByRole('status')).not.toBeInTheDocument();
  expect(screen.getByRole('switch', { name: 'Web search' })).toBe(search);
});
