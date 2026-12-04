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

  it('anchors hover TooltipAnchor on the MenuItem only when the model label overflows', async () => {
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

    const item = screen.getByRole('menuitem');
    const label = screen.getByText(modelId);
    expect(item).toHaveAttribute('tabindex', '-1');
    expect(label).not.toHaveAttribute('tabindex');

    Object.defineProperty(label, 'clientWidth', { value: 220, configurable: true });
    Object.defineProperty(label, 'scrollWidth', { value: 220, configurable: true });
    fireEvent.mouseEnter(item);
    fireEvent.mouseMove(item, { screenX: 10, screenY: 10 });
    await settle(600);
    expect(screen.queryByRole('tooltip')).toBeNull();

    Object.defineProperty(label, 'scrollWidth', { value: 440, configurable: true });
    fireEvent.mouseLeave(item);
    fireEvent.mouseEnter(item);
    fireEvent.mouseMove(item, { screenX: 25, screenY: 10 });
    await settle(600);
    expect(screen.getByRole('tooltip')).toHaveTextContent(modelId);
  });

  it('reveals truncated model tooltip on MenuItem keyboard focus without firing on nested Pin focus', async () => {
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

    const item = screen.getByRole('menuitem');
    const label = screen.getByText(modelId);
    const pinBtn = screen.getByRole('button', { name: 'com_ui_pin' });

    // Unclipped: keyboard focus on MenuItem stays silent.
    Object.defineProperty(label, 'clientWidth', { value: 220, configurable: true });
    Object.defineProperty(label, 'scrollWidth', { value: 220, configurable: true });
    fireEvent.keyDown(document.body, { key: 'ArrowDown' });
    act(() => {
      item.focus();
    });
    await settle(100);
    expect(screen.queryByRole('tooltip')).toBeNull();

    // Clipped: focusing the nested Pin control stays silent, while focusing the MenuItem opens tooltip.
    Object.defineProperty(label, 'scrollWidth', { value: 440, configurable: true });
    fireEvent.keyDown(document.body, { key: 'Tab' });
    act(() => {
      pinBtn.focus();
    });
    await settle(100);
    expect(screen.queryByRole('tooltip')).toBeNull();

    fireEvent.keyDown(document.body, { key: 'ArrowDown' });
    act(() => {
      item.focus();
    });
    await settle(100);
    expect(screen.getByRole('tooltip')).toHaveTextContent(modelId);
  });
});
