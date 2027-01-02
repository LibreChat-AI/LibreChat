/**
 * @jest-environment jsdom
 */
import React from 'react';
import { FormProvider, useForm } from 'react-hook-form';
import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { EModelEndpoint, agentParamSettings } from 'librechat-data-provider';
import type {
  DynamicSettingProps,
  TEndpointsConfig,
  TStartupConfig,
} from 'librechat-data-provider';
import type { UseFormReturn } from 'react-hook-form';
import type { LoadFailure } from '~/hooks/useLoadFailure';
import type { AgentForm } from '~/common';
import { WorkspaceContext } from '~/components/Workspace/presentation';
import ModelPanel from './ModelPanel';

const mockWebSearchAllowed = jest.fn(() => true);

const mockEndpoints = jest.fn<TEndpointsConfig, []>(() => ({}));
const mockStartupConfig = jest.fn<Partial<TStartupConfig>, []>(() => ({}));

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  TooltipAnchor: ({ render }: { render: React.ReactNode }) => render,
  InfoHoverCard: ({ text, content }: { text?: string; content?: React.ReactNode }) => (
    <div>{content ?? text}</div>
  ),
  Switch: ({
    id,
    checked,
    disabled,
    onCheckedChange,
    'aria-label': ariaLabel,
  }: {
    id?: string;
    checked: boolean;
    disabled?: boolean;
    onCheckedChange: (value: boolean) => void;
    'aria-label'?: string;
  }) => (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      aria-label={ariaLabel}
      onClick={() => onCheckedChange(!checked)}
    />
  ),
}));

/** The packed layout has its own suite; here it only has to be what a full page draws. */
jest.mock('~/components/SidePanel/Parameters/Packed', () => ({
  __esModule: true,
  default: ({ sections }: { sections: Array<{ id: string }> }) => (
    <div data-testid="parameters-packed">{sections.map((section) => section.id).join(',')}</div>
  ),
}));

/** The chat's selector, driven by the form. Its own behavior has its own suite; here it
 *  only has to be the one control this page offers for the provider and the model. */
jest.mock('./ModelSelect', () => ({
  __esModule: true,
  default: ({ providers }: { providers: Array<{ value: string }> }) => (
    <button type="button" id="provider" data-testid="model-select">
      {providers.map((provider) => provider.value).join(',')}
    </button>
  ),
}));

jest.mock('~/components/SidePanel/Parameters/components', () => {
  const Stub = ({ settingKey }: { settingKey: string }) => (
    <div data-testid={`param-${settingKey}`} />
  );
  const Switch = jest.requireActual('~/components/SidePanel/Parameters/DynamicSwitch').default;
  return {
    componentMapping: {
      slider: Stub,
      switch: (props: DynamicSettingProps) =>
        props.settingKey === 'web_search' || props.settingKey === 'useResponsesApi' ? (
          <Switch {...props} />
        ) : (
          <Stub settingKey={props.settingKey} />
        ),
      input: Stub,
      tags: Stub,
      textarea: Stub,
      combobox: Stub,
      dropdown: Stub,
      checkbox: Stub,
    },
  };
});

jest.mock('~/data-provider', () => ({
  useGetEndpointsQuery: () => ({ data: mockEndpoints() }),
  useGetStartupConfig: () => ({ data: mockStartupConfig() }),
  useReasoningCapabilitiesQuery: () => ({ data: undefined }),
}));

jest.mock('~/Providers', () => ({
  useChatContext: () => ({ preset: null }),
  useLiveAnnouncer: () => ({ announcePolite: jest.fn() }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useHasAccess: () => mockWebSearchAllowed(),
  useParameterEffects: jest.requireActual('~/hooks/Conversations/useParameterEffects').default,
}));

jest.mock('~/utils', () => ({
  cn: (...classes: Array<string | false | undefined>) => classes.filter(Boolean).join(' '),
  getModelLabel: jest.requireActual('~/utils/endpoints').getModelLabel,
}));

function TestForm({
  defaultModel = '',
  defaultModelParameters = {},
  defaultProvider = '',
  formRef,
  modelsError = false,
  modelsReady,
  modelFailure,
  providers = [{ label: 'Custom', value: 'custom' }],
  setActivePanel = jest.fn(),
}: {
  defaultModel?: string;
  defaultModelParameters?: Partial<AgentForm['model_parameters']>;
  defaultProvider?: string;
  formRef?: React.MutableRefObject<UseFormReturn<AgentForm> | null>;
  /** The catalogue belongs to the selector in the form now; this view only learns whether
   *  it is ready. Kept in the fixture so each case still states what it assumes. */
  models: Record<string, string[]>;
  modelsError?: boolean;
  modelsReady: boolean;
  modelFailure?: LoadFailure | null;
  providers?: Array<{ label: string; value: string }>;
  setActivePanel?: jest.Mock;
}) {
  const methods = useForm<AgentForm>({
    defaultValues: {
      provider: defaultProvider,
      model: defaultModel,
      model_parameters: defaultModelParameters as AgentForm['model_parameters'],
    },
  });

  if (formRef) {
    formRef.current = methods;
  }

  return (
    <FormProvider {...methods}>
      <ModelPanel
        providers={providers}
        modelsError={modelsError}
        modelsReady={modelsReady}
        modelFailure={modelFailure}
        setActivePanel={setActivePanel}
      />
    </FormProvider>
  );
}

describe('ModelPanel', () => {
  beforeEach(() => {
    localStorage.clear();
    mockEndpoints.mockReturnValue({});
    mockStartupConfig.mockReturnValue({});
    mockWebSearchAllowed.mockReturnValue(true);
  });

  it.each(['openAI', 'Gateway'])(
    'restores %s settings on a round trip through Mistral',
    (provider) => {
      const formRef: React.MutableRefObject<UseFormReturn<AgentForm> | null> = { current: null };
      const custom = { order: 0, type: EModelEndpoint.custom };
      mockEndpoints.mockReturnValue({ Mistral: custom, Gateway: custom });
      const saved = { top_p: 0.9, max_tokens: 500, frequency_penalty: 1 };
      render(
        <TestForm
          defaultProvider={provider}
          defaultModel="opaque"
          defaultModelParameters={saved}
          formRef={formRef}
          models={{ [provider]: ['opaque'], Mistral: ['opaque'] }}
          modelsReady={true}
        />,
      );
      act(() => formRef.current?.setValue('provider', 'Mistral'));
      expect(formRef.current?.getValues('model_parameters')).toMatchObject({
        topP: 0.9,
        maxTokens: 500,
      });
      act(() => formRef.current?.setValue('provider', provider));
      expect(formRef.current?.getValues('model_parameters')).toEqual(saved);
    },
  );

  it('updates Responses routing from the native web-search form field without rewriting it', () => {
    const endpoint = EModelEndpoint.openAI;
    const model = 'gpt-6-cyber';
    mockEndpoints.mockReturnValue({
      [endpoint]: {
        order: 0,
        responsesApiRouting: {
          [model]: {
            default: false,
            on: true,
            off: false,
            withWebSearch: { default: true, on: true, off: true },
          },
        },
      },
    });
    const formRef: React.MutableRefObject<UseFormReturn<AgentForm> | null> = { current: null };
    const { getByRole } = render(
      <TestForm
        defaultProvider={endpoint}
        defaultModel={model}
        defaultModelParameters={{ useResponsesApi: false }}
        formRef={formRef}
        models={{ [endpoint]: [model] }}
        modelsReady={true}
      />,
    );
    const responses = getByRole('switch', { name: 'com_endpoint_use_responses_api' });
    const search = getByRole('switch', { name: 'com_ui_web_search' });
    expect(responses).not.toBeChecked();
    expect(responses).toBeEnabled();
    fireEvent.click(search);
    expect(responses).toBeChecked();
    expect(responses).toBeDisabled();
    expect(formRef.current?.getValues('model_parameters')).toEqual({
      web_search: true,
      useResponsesApi: false,
    });
    fireEvent.click(search);
    expect(responses).not.toBeChecked();
    expect(responses).toBeEnabled();
  });

  it('explains a denied native search control without changing saved model parameters', () => {
    mockWebSearchAllowed.mockReturnValue(false);
    const formRef: React.MutableRefObject<UseFormReturn<AgentForm> | null> = { current: null };
    const parameters = { web_search: true, useResponsesApi: true };
    const { getByRole, queryByRole, rerender } = render(
      <TestForm
        defaultProvider={EModelEndpoint.openAI}
        defaultModel="gpt-4o"
        defaultModelParameters={parameters}
        formRef={formRef}
        models={{ [EModelEndpoint.openAI]: ['gpt-4o'] }}
        modelsReady={true}
      />,
    );

    expect(getByRole('status')).toHaveTextContent('com_ui_native_web_search_denied');
    expect(formRef.current?.getValues('model_parameters')).toEqual(parameters);

    mockWebSearchAllowed.mockReturnValue(true);
    rerender(
      <TestForm
        defaultProvider={EModelEndpoint.openAI}
        defaultModel="gpt-4o"
        defaultModelParameters={parameters}
        formRef={formRef}
        models={{ [EModelEndpoint.openAI]: ['gpt-4o'] }}
        modelsReady={true}
      />,
    );
    expect(queryByRole('status')).toBeNull();
    expect(formRef.current?.getValues('model_parameters')).toEqual(parameters);
  });

  it.each([
    ['unset', {}],
    ['explicitly false', { web_search: false }],
  ])('does not show a search warning when web search is %s on the agent', (_label, params) => {
    mockWebSearchAllowed.mockReturnValue(false);
    const { queryByRole } = render(
      <TestForm
        defaultProvider={EModelEndpoint.openAI}
        defaultModel="gpt-4o"
        defaultModelParameters={params}
        models={{ [EModelEndpoint.openAI]: ['gpt-4o'] }}
        modelsReady={true}
      />,
    );
    expect(queryByRole('status')).toBeNull();
  });

  it('explains a denied search when endpoint addParams enable native search despite saved false', () => {
    mockWebSearchAllowed.mockReturnValue(false);
    mockEndpoints.mockReturnValue({
      [EModelEndpoint.azureOpenAI]: {
        order: 0,
        nativeWebSearch: { 'gpt-4o': true, 'gpt-4o-mini': false },
      },
    });
    const formRef: React.MutableRefObject<UseFormReturn<AgentForm> | null> = { current: null };
    const { getByRole, queryByRole, rerender } = render(
      <TestForm
        key="azure-on"
        defaultProvider={EModelEndpoint.azureOpenAI}
        defaultModel="gpt-4o"
        defaultModelParameters={{ web_search: false }}
        formRef={formRef}
        models={{ [EModelEndpoint.azureOpenAI]: ['gpt-4o', 'gpt-4o-mini'] }}
        modelsReady={true}
      />,
    );
    expect(getByRole('status')).toHaveTextContent('com_ui_native_web_search_denied');
    expect(formRef.current?.getValues('model_parameters')).toEqual({ web_search: false });

    rerender(
      <TestForm
        key="azure-off"
        defaultProvider={EModelEndpoint.azureOpenAI}
        defaultModel="gpt-4o-mini"
        defaultModelParameters={{ web_search: true }}
        models={{ [EModelEndpoint.azureOpenAI]: ['gpt-4o', 'gpt-4o-mini'] }}
        modelsReady={true}
      />,
    );
    expect(queryByRole('status')).toBeNull();
  });

  it('explains a denied search when customParams default enables web_search unless explicitly false or dropped', () => {
    mockWebSearchAllowed.mockReturnValue(false);
    mockEndpoints.mockReturnValue({
      custom: {
        order: 0,
        type: EModelEndpoint.custom,
        customParams: {
          defaultParamsEndpoint: EModelEndpoint.openAI,
          paramDefinitions: [{ key: 'web_search', default: true }],
        },
      },
    });

    const { getByRole, queryByRole, rerender } = render(
      <TestForm
        key="default-on"
        defaultProvider="custom"
        defaultModel="custom-model"
        models={{ custom: ['custom-model'] }}
        modelsReady={true}
      />,
    );
    expect(getByRole('status')).toHaveTextContent('com_ui_native_web_search_denied');

    rerender(
      <TestForm
        key="explicit-false"
        defaultProvider="custom"
        defaultModel="custom-model"
        defaultModelParameters={{ web_search: false }}
        models={{ custom: ['custom-model'] }}
        modelsReady={true}
      />,
    );
    expect(queryByRole('status')).toBeNull();

    mockStartupConfig.mockReturnValue({
      endpointsDropParamsMap: { custom: ['web_search'] },
    });
    rerender(
      <TestForm
        key="dropped"
        defaultProvider="custom"
        defaultModel="custom-model"
        models={{ custom: ['custom-model'] }}
        modelsReady={true}
      />,
    );
    expect(queryByRole('status')).toBeNull();
  });

  it('does not show a search warning for a provider without native search', () => {
    mockWebSearchAllowed.mockReturnValue(false);
    const { queryByRole } = render(
      <TestForm defaultProvider="removed-provider" models={{}} modelsReady={true} />,
    );
    expect(queryByRole('status')).toBeNull();
  });

  it('keeps the configured model without repeating its name in settings', () => {
    mockEndpoints.mockReturnValue({
      custom: { order: 0, modelLabels: { 'custom-model': ' Custom Model ' } },
    });
    const formRef: React.MutableRefObject<UseFormReturn<AgentForm> | null> = { current: null };
    const { queryByText } = render(
      <WorkspaceContext.Provider value={true}>
        <TestForm
          defaultProvider="custom"
          defaultModel="custom-model"
          formRef={formRef}
          models={{ custom: ['custom-model'] }}
          modelsReady={true}
        />
      </WorkspaceContext.Provider>,
    );

    expect(queryByText('Custom Model')).toBeNull();
    expect(formRef.current?.getValues('model')).toBe('custom-model');
  });

  it('declares the agent text-only from the switch below the model', () => {
    const formRef: React.MutableRefObject<UseFormReturn<AgentForm> | null> = { current: null };
    const { getByRole, getByText } = render(
      <TestForm
        defaultProvider="custom"
        defaultModel="custom-model"
        formRef={formRef}
        models={{ custom: ['custom-model'] }}
        modelsReady={true}
      />,
    );

    const toggle = getByRole('switch', { name: 'com_ui_agent_text_only' });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    expect(getByText('com_ui_agent_text_only_info')).toBeInTheDocument();
    fireEvent.click(toggle);
    expect(formRef.current?.getValues('text_only')).toBe(true);
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(toggle);
    expect(formRef.current?.getValues('text_only')).toBe(false);
  });

  it('marks the view busy while the catalogue is still loading', () => {
    const { container } = render(
      <TestForm defaultProvider="custom" models={{}} modelsReady={false} />,
    );

    expect(container.firstChild).toHaveAttribute('aria-busy', 'true');
  });

  it('explains the failure when the catalogue cannot be loaded', () => {
    const retry = jest.fn();
    const { getByRole, queryByRole, container, rerender } = render(
      <TestForm
        defaultProvider="custom"
        models={{}}
        modelsError={true}
        modelsReady={true}
        modelFailure={{
          error: new Error('down'),
          isRetrying: false,
          manualRetryFailed: false,
          retry,
        }}
      />,
    );

    expect(getByRole('alert')).toHaveTextContent('com_error_models_not_loaded');
    expect(container.firstChild).toHaveAttribute('aria-busy', 'false');
    fireEvent.click(getByRole('button', { name: 'com_ui_retry' }));
    expect(retry).toHaveBeenCalledTimes(1);

    rerender(
      <TestForm
        defaultProvider="custom"
        models={{}}
        modelsError={true}
        modelsReady={true}
        modelFailure={{
          error: new Error('down'),
          isRetrying: true,
          manualRetryFailed: true,
          retry,
        }}
      />,
    );
    expect(getByRole('button', { name: 'Retrying' })).toHaveAttribute('aria-busy', 'true');
    expect(getByRole('alert')).toHaveTextContent('Try refreshing the page');

    rerender(
      <TestForm
        defaultProvider="custom"
        models={{}}
        modelsError={true}
        modelsReady={true}
        modelFailure={{
          error: { isAxiosError: true, response: { status: 403 } },
          isRetrying: false,
          retry,
        }}
      />,
    );
    expect(queryByRole('button', { name: 'com_ui_retry' })).toBeNull();
  });

  it('offers one selector for the provider and model in place of the two dropdowns', () => {
    const { container, getByTestId, queryByTestId } = render(
      <TestForm
        defaultProvider="custom"
        defaultModel="custom-model"
        models={{ custom: ['custom-model'] }}
        modelsReady={true}
        providers={[
          { label: 'Custom', value: 'custom' },
          { label: 'Other', value: 'other' },
        ]}
      />,
    );

    expect(getByTestId('model-select')).toHaveTextContent('custom,other');
    expect(container.querySelector('label[for="provider"]')).not.toBeNull();
    expect(container.querySelector('label[for="model"]')).toBeNull();
    expect(container.querySelector('#model')).toBeNull();
    expect(
      container.querySelectorAll(
        'label:not([for="agent-text-only"]):not([for$="-dynamic-switch"])',
      ),
    ).toHaveLength(1);
    expect(queryByTestId('parameters-model')).toBeNull();
  });

  it('shows the parameters alone on a full page', () => {
    const { getByRole, queryByText, queryByTestId } = render(
      <WorkspaceContext.Provider value={true}>
        <TestForm
          defaultProvider="custom"
          defaultModel="custom-model"
          models={{ custom: ['custom-model'] }}
          modelsReady={true}
        />
      </WorkspaceContext.Provider>,
    );

    expect(getByRole('heading', { name: 'com_ui_model_parameters' })).toBeInTheDocument();
    expect(queryByText('custom-model')).toBeNull();
    expect(queryByTestId('model-select')).toBeNull();
  });

  it('resets the model parameters even when a group is collapsed', () => {
    const formRef: React.MutableRefObject<UseFormReturn<AgentForm> | null> = { current: null };
    const setActivePanel = jest.fn();
    const { getByRole, queryByRole } = render(
      <WorkspaceContext.Provider value={true}>
        <TestForm
          defaultProvider={EModelEndpoint.openAI}
          defaultModel="gpt-4o"
          defaultModelParameters={{ temperature: 0.5 }}
          formRef={formRef}
          models={{ [EModelEndpoint.openAI]: ['gpt-4o'] }}
          modelsReady={true}
          setActivePanel={setActivePanel}
        />
      </WorkspaceContext.Provider>,
    );

    fireEvent.click(getByRole('button', { name: 'com_ui_params_limits_input' }));
    expect(queryByRole('switch', { name: 'com_ui_agent_text_only' })).toBeNull();
    const reset = getByRole('button', { name: /com_ui_reset_var/ });
    fireEvent.click(reset);
    expect(formRef.current?.getValues('model_parameters')).toEqual({});
    /* A parameter change alone is an edit: leaving asks first and a chat saves it first. */
    expect(formRef.current?.getFieldState('model_parameters').isDirty).toBe(true);

    fireEvent.click(getByRole('button', { name: 'com_ui_close' }));
    expect(setActivePanel).toHaveBeenCalledWith('builder');
  });

  it('keeps the panel layout and its Reset under the parameters in the side panel', () => {
    const { container, getByRole, queryByTestId } = render(
      <TestForm
        defaultProvider={EModelEndpoint.openAI}
        defaultModel="gpt-4o"
        models={{ [EModelEndpoint.openAI]: ['gpt-4o'] }}
        modelsReady={true}
      />,
    );

    expect(queryByTestId('parameters-packed')).toBeNull();
    expect(container.querySelector('section')).not.toBeNull();
    const reset = getByRole('button', { name: /com_ui_reset_var/ });
    expect(container.querySelector('header')).not.toContainElement(reset);
  });

  it.each([
    [EModelEndpoint.anthropic, 'claude-opus-5'],
    [EModelEndpoint.bedrock, 'global.anthropic.claude-opus-5'],
  ])(
    'preserves saved %s settings through model switches and a restored form',
    (provider, previousModel) => {
      const saved = {
        thinking: false,
        thinkingBudget: 4096,
        temperature: 0.7,
        topP: 0.9,
        topK: 40,
      };
      const formRef: React.MutableRefObject<UseFormReturn<AgentForm> | null> = { current: null };
      const renderForm = (model: string, parameters = saved) => (
        <TestForm
          defaultProvider={provider}
          defaultModel={model}
          defaultModelParameters={parameters}
          formRef={formRef}
          models={{ [provider]: [previousModel, `${previousModel}-5`] }}
          modelsReady={true}
        />
      );
      const { unmount } = render(renderForm(previousModel));
      act(() => formRef.current?.setValue('model', `${previousModel}-5`));
      expect(formRef.current?.getValues('model_parameters')).toEqual(saved);
      act(() => formRef.current?.setValue('model', previousModel));
      expect(formRef.current?.getValues('model_parameters')).toEqual(saved);
      act(() => formRef.current?.setValue('model', `${previousModel}-5`));
      const restored = JSON.parse(JSON.stringify(formRef.current?.getValues('model_parameters')));
      unmount();
      render(renderForm(`${previousModel}-5`, restored));
      expect(formRef.current?.getValues('model_parameters')).toEqual(saved);
    },
  );

  it('clears the parameters and spins the reset icon one turn on every press', () => {
    const formRef: React.MutableRefObject<UseFormReturn<AgentForm> | null> = { current: null };
    const { getByRole, container } = render(
      <TestForm
        defaultProvider={EModelEndpoint.openAI}
        defaultModel="gpt-4o"
        defaultModelParameters={{ temperature: 0.5 }}
        formRef={formRef}
        models={{ [EModelEndpoint.openAI]: ['gpt-4o'] }}
        modelsReady={true}
      />,
    );
    const reset = getByRole('button', { name: /com_ui_reset_var/ });
    const icon = () => reset.querySelector('svg');

    expect(icon()).not.toHaveClass('animate-reset-spin');
    const first = icon();

    fireEvent.click(reset);
    expect(formRef.current?.getValues('model_parameters')).toEqual({});
    /* A parameter change alone is an edit: leaving asks first and a chat saves it first. */
    expect(formRef.current?.getFieldState('model_parameters').isDirty).toBe(true);
    expect(icon()).toHaveClass('animate-reset-spin');
    expect(icon()).not.toBe(first);

    const afterFirst = icon();
    fireEvent.click(reset);
    expect(icon()).toHaveClass('animate-reset-spin');
    expect(icon()).not.toBe(afterFirst);
    expect(container.querySelectorAll('.animate-reset-spin')).toHaveLength(1);
  });

  it('prunes a saved model_parameters value once its endpoint drops the matching param', async () => {
    mockStartupConfig.mockReturnValue({
      endpointsDropParamsMap: { [EModelEndpoint.openAI]: ['topP'] },
    });

    const formRef: React.MutableRefObject<UseFormReturn<AgentForm> | null> = { current: null };
    render(
      <TestForm
        defaultProvider={EModelEndpoint.openAI}
        defaultModel="gpt-4o"
        defaultModelParameters={{ model: 'deployment-override', temperature: 0.5, top_p: 0.9 }}
        formRef={formRef}
        models={{ [EModelEndpoint.openAI]: ['gpt-4o'] }}
        modelsReady={true}
      />,
    );

    await waitFor(() => {
      expect(formRef.current?.getValues('model_parameters')).toEqual({
        model: 'deployment-override',
        temperature: 0.5,
      });
    });
  });

  it('keeps a saved model_parameters value while its control is still visible', () => {
    const formRef: React.MutableRefObject<UseFormReturn<AgentForm> | null> = { current: null };
    render(
      <TestForm
        defaultProvider={EModelEndpoint.openAI}
        defaultModel="gpt-4o"
        defaultModelParameters={{ temperature: 0.5, top_p: 0.9 }}
        formRef={formRef}
        models={{ [EModelEndpoint.openAI]: ['gpt-4o'] }}
        modelsReady={true}
      />,
    );

    expect(formRef.current?.getValues('model_parameters')).toEqual({
      temperature: 0.5,
      top_p: 0.9,
    });
  });

  it('keeps saved model_parameters when the provider has no known parameter settings', () => {
    const formRef: React.MutableRefObject<UseFormReturn<AgentForm> | null> = { current: null };
    render(
      <TestForm
        defaultProvider="removed-provider"
        defaultModel="removed-model"
        defaultModelParameters={{ temperature: 0.5, top_p: 0.9 }}
        formRef={formRef}
        models={{ 'removed-provider': ['removed-model'] }}
        modelsReady={true}
      />,
    );

    expect(formRef.current?.getValues('model_parameters')).toEqual({
      temperature: 0.5,
      top_p: 0.9,
    });
  });

  it('gives a numeric parameter one of the two columns', () => {
    const { getByTestId } = render(
      <TestForm
        defaultProvider={EModelEndpoint.openAI}
        defaultModel="gpt-4o"
        models={{ [EModelEndpoint.openAI]: ['gpt-4o'] }}
        modelsReady={true}
      />,
    );

    expect(getByTestId('param-maxContextTokens').parentElement).toHaveClass('col-span-1');
  });

  it('gives a toggle one of the two columns', () => {
    const { getByTestId } = render(
      <TestForm
        defaultProvider={EModelEndpoint.openAI}
        defaultModel="gpt-4o"
        models={{ [EModelEndpoint.openAI]: ['gpt-4o'] }}
        modelsReady={true}
      />,
    );

    expect(getByTestId('param-resendFiles').parentElement).toHaveClass('col-span-1');
  });

  it('gives free text the whole row', () => {
    const { getByTestId } = render(
      <TestForm
        defaultProvider={EModelEndpoint.openAI}
        defaultModel="gpt-4o"
        models={{ [EModelEndpoint.openAI]: ['gpt-4o'] }}
        modelsReady={true}
      />,
    );

    expect(getByTestId('param-stop').parentElement).toHaveClass('col-span-2');
  });

  it('files the parameters under the same headings as the chat panel', () => {
    const { getByRole } = render(
      <TestForm
        defaultProvider={EModelEndpoint.openAI}
        defaultModel="gpt-4o"
        models={{ [EModelEndpoint.openAI]: ['gpt-4o'] }}
        modelsReady={true}
      />,
    );

    expect(getByRole('heading', { name: 'com_ui_params_limits' })).toBeInTheDocument();
  });

  it('prunes saved model_parameters when every known setting is dropped', async () => {
    mockStartupConfig.mockReturnValue({
      endpointsDropParamsMap: {
        [EModelEndpoint.openAI]: (agentParamSettings[EModelEndpoint.openAI] ?? []).map(
          ({ key }) => key,
        ),
      },
    });

    const formRef: React.MutableRefObject<UseFormReturn<AgentForm> | null> = { current: null };
    render(
      <TestForm
        defaultProvider={EModelEndpoint.openAI}
        defaultModel="gpt-4o"
        defaultModelParameters={{ temperature: 0.5, top_p: 0.9 }}
        formRef={formRef}
        models={{ [EModelEndpoint.openAI]: ['gpt-4o'] }}
        modelsReady={true}
      />,
    );

    await waitFor(() => {
      expect(formRef.current?.getValues('model_parameters')).toEqual({});
    });
  });

  it('shows the Responses API note when web search switches an OpenAI-compatible custom endpoint', () => {
    mockEndpoints.mockReturnValue({
      OVHcloud: { order: 0, type: EModelEndpoint.custom },
    });

    const { getByRole, queryByRole } = render(
      <TestForm
        defaultProvider="OVHcloud"
        defaultModel="qwen3.5-397b"
        models={{ OVHcloud: ['qwen3.5-397b'] }}
        modelsReady={true}
      />,
    );

    expect(queryByRole('status')).toBeNull();
    fireEvent.click(getByRole('switch', { name: 'com_ui_web_search' }));
    expect(getByRole('status')).toHaveTextContent('com_ui_web_search_uses_responses_api');

    fireEvent.click(getByRole('switch', { name: 'com_endpoint_use_responses_api' }));
    expect(queryByRole('status')).toBeNull();
  });

  it('hides the custom Responses API note when useResponsesApi is dropped or web search is role-denied', () => {
    mockEndpoints.mockReturnValue({
      OVHcloud: { order: 0, type: EModelEndpoint.custom },
    });
    mockStartupConfig.mockReturnValue({
      endpointsDropParamsMap: { OVHcloud: ['useResponsesApi'] },
    });

    const { queryByRole, unmount } = render(
      <TestForm
        defaultProvider="OVHcloud"
        defaultModel="qwen3.5-397b"
        defaultModelParameters={{ web_search: true }}
        models={{ OVHcloud: ['qwen3.5-397b'] }}
        modelsReady={true}
      />,
    );

    expect(queryByRole('status')).toBeNull();
    unmount();

    mockStartupConfig.mockReturnValue({});
    mockWebSearchAllowed.mockReturnValue(false);
    const denied = render(
      <TestForm
        defaultProvider="OVHcloud"
        defaultModel="qwen3.5-397b"
        defaultModelParameters={{ web_search: true }}
        models={{ OVHcloud: ['qwen3.5-397b'] }}
        modelsReady={true}
      />,
    );

    expect(denied.getByRole('status')).toHaveTextContent('com_ui_native_web_search_denied');
    expect(denied.queryByText('com_ui_web_search_uses_responses_api')).toBeNull();
  });
});
