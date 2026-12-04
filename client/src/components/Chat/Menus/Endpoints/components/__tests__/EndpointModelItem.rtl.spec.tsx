import React from 'react';
import { EModelEndpoint } from 'librechat-data-provider';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { Endpoint, SelectedValues } from '~/common';
import { EndpointModelItem } from '../EndpointModelItem';

const mockHandleSelectModel = jest.fn();
const mockSelectedValues: SelectedValues = { endpoint: '', model: '', modelSpec: '' };

jest.mock('~/components/Chat/Menus/Endpoints/ModelSelectorContext', () => ({
  useModelSelectorContext: () => ({
    handleSelectModel: mockHandleSelectModel,
    selectedValues: mockSelectedValues,
    endpointsConfig: {},
  }),
}));

jest.mock('~/components/Chat/Menus/Endpoints/CustomMenu', () => {
  const actualReact = jest.requireActual<typeof import('react')>('react');
  return {
    CustomMenuItem: actualReact.forwardRef(function MockMenuItem(
      { children, ...rest }: { children?: React.ReactNode },
      ref: React.Ref<HTMLDivElement>,
    ) {
      return actualReact.createElement('div', { ref, role: 'menuitem', ...rest }, children);
    }),
  };
});

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

jest.mock('~/components/Chat/Menus/Endpoints/useActiveItem', () => ({
  __esModule: true,
  default: () => ({ ref: { current: null }, isActive: false }),
}));

describe('EndpointModelItem RTL directionality and overflow tooltip', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.runOnlyPendingTimers();
    jest.useRealTimers();
  });

  it('sets dir=ltr for technical model IDs and dir=auto for agent display names', () => {
    const modelId = 'gpt-5-enterprise-ultra-long-model-identifier-2026-12-01-preview';
    const openAIEndpoint: Endpoint = {
      value: EModelEndpoint.openAI,
      label: 'OpenAI',
      hasModels: true,
      models: [{ name: modelId }],
      icon: null,
    };

    const { rerender } = render(
      <EndpointModelItem
        modelId={modelId}
        endpoint={openAIEndpoint}
        isFavorite={false}
        onToggleFavorite={jest.fn()}
      />,
    );

    const modelSpan = screen.getByText(modelId);
    expect(modelSpan).toHaveAttribute('dir', 'ltr');
    expect(modelSpan).not.toHaveAttribute('title');
    expect(modelSpan).not.toHaveAttribute('tabindex');

    const arabicAgentName = 'نور الهدى عبد الرحمن — مساعد تحليل البيانات';
    const agentsEndpoint: Endpoint = {
      value: EModelEndpoint.agents,
      label: 'Agents',
      hasModels: true,
      models: [{ name: 'agent_1' }],
      agentNames: { agent_1: arabicAgentName },
      icon: null,
    };

    rerender(
      <EndpointModelItem
        modelId="agent_1"
        endpoint={agentsEndpoint}
        isFavorite={false}
        onToggleFavorite={jest.fn()}
      />,
    );

    expect(screen.getByText(arabicAgentName)).toHaveAttribute('dir', 'auto');
  });

  it('shows TooltipAnchor on hover only when model label overflows and stays non-focusable', async () => {
    const settle = (ms: number) =>
      act(async () => {
        jest.advanceTimersByTime(ms);
      });
    const modelId = 'gpt-5-enterprise-ultra-long-model-identifier-2026-12-01-preview';
    const openAIEndpoint: Endpoint = {
      value: EModelEndpoint.openAI,
      label: 'OpenAI',
      hasModels: true,
      models: [{ name: modelId }],
      icon: null,
    };

    render(
      <EndpointModelItem
        modelId={modelId}
        endpoint={openAIEndpoint}
        isGlobal={true}
        isFavorite={false}
        onToggleFavorite={jest.fn()}
      />,
    );

    const label = screen.getByText(modelId);
    Object.defineProperty(label, 'clientWidth', { value: 220, configurable: true });
    Object.defineProperty(label, 'scrollWidth', { value: 220, configurable: true });
    fireEvent.mouseEnter(label);
    fireEvent.mouseMove(label, { screenX: 10, screenY: 10 });
    await settle(600);
    expect(screen.queryByRole('tooltip')).toBeNull();

    Object.defineProperty(label, 'scrollWidth', { value: 440, configurable: true });
    fireEvent.mouseLeave(label);
    fireEvent.mouseEnter(label);
    fireEvent.mouseMove(label, { screenX: 25, screenY: 10 });
    await settle(600);
    expect(screen.getByRole('tooltip')).toHaveTextContent(modelId);
  });
});
