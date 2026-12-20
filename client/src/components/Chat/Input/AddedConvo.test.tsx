/**
 * @jest-environment jsdom
 */
import React from 'react';
import { EModelEndpoint } from 'librechat-data-provider';
import { fireEvent, render, screen } from '@testing-library/react';
import type {
  TAgentsMap,
  TConversation,
  TStartupConfig,
  TEndpointsConfig,
} from 'librechat-data-provider';
import { LocaleProvider } from '~/Providers/LocaleContext';
import AddedConvo from './AddedConvo';

let mockEndpointsConfig: TEndpointsConfig = {};
let mockStartupConfig: Partial<TStartupConfig> | undefined = undefined;
let mockAgentsMap: TAgentsMap = {};

jest.mock('~/data-provider', () => ({
  useGetEndpointsQuery: () => ({ data: mockEndpointsConfig }),
  useGetStartupConfig: () => ({ data: mockStartupConfig }),
}));

jest.mock('~/Providers', () => ({
  useAgentsMapContext: () => mockAgentsMap,
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

jest.mock('~/components/Endpoints', () => ({
  EndpointIcon: () => null,
}));

const addedConvo: TConversation = {
  conversationId: 'new',
  endpoint: 'Anthropic' as TConversation['endpoint'],
  title: '',
  createdAt: '',
  updatedAt: '',
  model: 'claude-opus-4-7',
};

describe('AddedConvo', () => {
  beforeEach(() => {
    mockEndpointsConfig = {};
    mockStartupConfig = undefined;
    mockAgentsMap = {};
  });

  it('displays the configured model label', () => {
    mockEndpointsConfig = {
      Anthropic: {
        order: 0,
        modelLabels: { 'claude-opus-4-7': 'Claude Opus 4.7' },
      },
    };

    render(<AddedConvo addedConvo={addedConvo} setAddedConvo={jest.fn()} />);

    expect(screen.getByText('+ Claude Opus 4.7')).toBeInTheDocument();
  });

  it('falls back to the model id when the configured label is empty', () => {
    mockEndpointsConfig = {
      Anthropic: { order: 0, modelLabels: { 'claude-opus-4-7': '' } },
    };

    render(<AddedConvo addedConvo={addedConvo} setAddedConvo={jest.fn()} />);

    expect(screen.getByText('+ claude-opus-4-7')).toBeInTheDocument();
  });

  it('displays the model spec label instead of the endpoint modelDisplayLabel when spec is set', () => {
    mockEndpointsConfig = {
      'My Gateway': {
        order: 0,
        modelDisplayLabel: 'My Gateway',
      },
    };
    mockStartupConfig = {
      modelSpecs: {
        enforce: true,
        prioritize: false,
        list: [
          {
            name: 'gpt-everyday',
            label: 'GPT Model (Everyday)',
            preset: {
              endpoint: 'My Gateway',
              model: 'gpt-4o',
            },
          },
        ],
      },
    };

    render(
      <AddedConvo
        addedConvo={{
          ...addedConvo,
          endpoint: 'My Gateway' as TConversation['endpoint'],
          model: 'gpt-4o',
          spec: 'gpt-everyday',
        }}
        setAddedConvo={jest.fn()}
      />,
    );

    expect(screen.getByText('+ GPT Model (Everyday)')).toBeInTheDocument();
    expect(screen.queryByText('+ My Gateway')).not.toBeInTheDocument();
  });

  it('resolves localized model spec labels for the active locale', () => {
    mockStartupConfig = {
      modelSpecs: {
        enforce: false,
        prioritize: false,
        list: [
          {
            name: 'fast-spec',
            label: { en: 'Fast Model', fr: 'Modèle rapide' },
            preset: {
              endpoint: 'My Gateway',
              model: 'gpt-4o-mini',
            },
          },
        ],
      },
    };

    render(
      <LocaleProvider locale="fr">
        <AddedConvo
          addedConvo={{
            ...addedConvo,
            endpoint: 'My Gateway' as TConversation['endpoint'],
            model: 'gpt-4o-mini',
            spec: 'fast-spec',
          }}
          setAddedConvo={jest.fn()}
        />
      </LocaleProvider>,
    );

    expect(screen.getByText('+ Modèle rapide')).toBeInTheDocument();
  });

  it('falls back to modelDisplayLabel, modelLabel, then model when spec is unknown or has an empty label', () => {
    mockEndpointsConfig = {
      'My Gateway': {
        order: 0,
        modelDisplayLabel: 'My Gateway',
      },
    };
    mockStartupConfig = {
      modelSpecs: {
        enforce: false,
        prioritize: false,
        list: [
          {
            name: 'blank-spec',
            label: '   ',
            preset: {
              endpoint: 'My Gateway',
              model: 'gpt-4o',
            },
          },
        ],
      },
    };

    const { rerender } = render(
      <AddedConvo
        addedConvo={{
          ...addedConvo,
          endpoint: 'My Gateway' as TConversation['endpoint'],
          model: 'gpt-4o',
          spec: 'unknown-spec',
          modelLabel: 'Custom Model Label',
        }}
        setAddedConvo={jest.fn()}
      />,
    );

    expect(screen.getByText('+ My Gateway')).toBeInTheDocument();

    mockEndpointsConfig = {};
    rerender(
      <AddedConvo
        addedConvo={{
          ...addedConvo,
          endpoint: 'My Gateway' as TConversation['endpoint'],
          model: 'gpt-4o',
          spec: 'blank-spec',
          modelLabel: 'Custom Model Label',
        }}
        setAddedConvo={jest.fn()}
      />,
    );

    expect(screen.getByText('+ Custom Model Label')).toBeInTheDocument();

    rerender(
      <AddedConvo
        addedConvo={{
          ...addedConvo,
          endpoint: 'My Gateway' as TConversation['endpoint'],
          model: 'gpt-4o',
          spec: null,
          modelLabel: null,
        }}
        setAddedConvo={jest.fn()}
      />,
    );

    expect(screen.getByText('+ gpt-4o')).toBeInTheDocument();
  });

  it('uses the spec label for agent-backed specs and preserves agent fallback when spec is absent', () => {
    mockAgentsMap = {
      agent_123: {
        id: 'agent_123',
        name: 'Research Agent',
      } as TAgentsMap[string],
    };
    mockStartupConfig = {
      modelSpecs: {
        enforce: false,
        prioritize: false,
        list: [
          {
            name: 'research-spec',
            label: 'Research Assistant',
            preset: {
              endpoint: EModelEndpoint.agents,
              agent_id: 'agent_123',
            },
          },
        ],
      },
    };

    const { rerender } = render(
      <AddedConvo
        addedConvo={{
          ...addedConvo,
          endpoint: EModelEndpoint.agents,
          agent_id: 'agent_123',
          model: 'private-model-name',
          spec: 'research-spec',
        }}
        setAddedConvo={jest.fn()}
      />,
    );

    expect(screen.getByText('+ Research Assistant')).toBeInTheDocument();

    rerender(
      <AddedConvo
        addedConvo={{
          ...addedConvo,
          endpoint: EModelEndpoint.agents,
          agent_id: 'agent_123',
          model: 'private-model-name',
          spec: null,
        }}
        setAddedConvo={jest.fn()}
      />,
    );

    expect(screen.getByText('+ Research Agent')).toBeInTheDocument();
  });

  it('clears the added conversation when the close button is clicked', () => {
    const setAddedConvo = jest.fn();

    render(<AddedConvo addedConvo={addedConvo} setAddedConvo={setAddedConvo} />);

    fireEvent.click(screen.getByRole('button', { name: 'com_ui_close_added_conversation' }));

    expect(setAddedConvo).toHaveBeenCalledWith(null);
  });

  it('renders nothing when addedConvo is null', () => {
    const { container } = render(<AddedConvo addedConvo={null} setAddedConvo={jest.fn()} />);

    expect(container).toBeEmptyDOMElement();
  });
});
