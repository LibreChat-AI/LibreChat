import React from 'react';
import { render, screen } from '@testing-library/react';
import type { TEndpointsConfig, TModelSpec } from 'librechat-data-provider';
import type { Endpoint } from '~/common';
import {
  TRIGGER_WIDTH_KEY,
  MIN_TRIGGER_WIDTH,
  MAX_TRIGGER_WIDTH,
  clampTriggerWidth,
  readTriggerWidth,
  writeTriggerWidth,
  isModelSelectorResolving,
} from '../bounds';
import { ModelSelectorContent } from '../ModelSelector';

jest.mock('@librechat/client', () => ({
  Skeleton: ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
    <div className={className} {...props} />
  ),
  TooltipAnchor: ({ description, render: child }: { description: string; render: JSX.Element }) => (
    <span data-testid="tooltip" data-description={description}>
      {child}
    </span>
  ),
}));

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('~/hooks/useCatalogWarmup', () => ({ activateCatalog: jest.fn() }));
jest.mock('~/hooks/useKeyboardShortcuts', () => ({
  useShortcutHint: (_: string, label: string) => `${label} (Ctrl+M)`,
  useShortcutAriaKey: () => 'Control+M',
}));

const mockContextValue = {
  selectedValues: { endpoint: 'anthropic', model: 'claude-sonnet-4-5', modelSpec: '' },
  mappedEndpoints: [] as Endpoint[],
  modelSpecs: [] as TModelSpec[],
  endpointsConfig: {} as TEndpointsConfig,
  setSearchValue: jest.fn(),
  setSelectedValues: jest.fn(),
  onOpenChange: jest.fn(),
};

jest.mock('../ModelSelectorContext', () => ({
  ModelSelectorProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useModelSelectorContext: () => mockContextValue,
}));
jest.mock('../ModelSelectorChatContext', () => ({
  ModelSelectorChatProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useModelSelectorChatContext: () => ({}),
}));
jest.mock('../utils', () => ({
  getSelectedIcon: () => <span data-testid="provider-icon" />,
  getDisplayValue: () => mockContextValue.selectedValues.model || 'com_ui_select_model',
}));
jest.mock('../components', () => ({
  renderModelSpecs: () => null,
  renderEndpoints: () => null,
  renderSearchResults: () => null,
  renderCustomGroups: () => null,
}));
jest.mock('../DialogManager', () => ({ __esModule: true, default: () => null }));
jest.mock('../CustomMenu', () => ({
  CustomMenu: ({ trigger }: { trigger: React.ReactNode }) => <div>{trigger}</div>,
}));

const baseInput = {
  selectedValues: { endpoint: '', model: '', modelSpec: '' },
  chatSelection: { endpoint: '', model: '', modelSpec: '' },
  mappedEndpoints: [
    { value: 'openAI', label: 'OpenAI', hasModels: true, isLoading: false, icon: null },
  ] as Endpoint[],
  modelSpecs: [] as TModelSpec[],
  startupLoading: false,
  endpointsLoading: false,
  rolesFetching: false,
  routeConversationPending: false,
};

describe('model selector trigger bounds and resolution', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    localStorage.clear();
  });

  it('clamps and persists measured trigger widths safely', () => {
    expect(clampTriggerWidth(NaN)).toBeNull();
    expect(clampTriggerWidth(0)).toBeNull();
    expect(clampTriggerWidth(90)).toBe(MIN_TRIGGER_WIDTH);
    expect(clampTriggerWidth(182.4)).toBe(182);
    expect(clampTriggerWidth(500)).toBe(MAX_TRIGGER_WIDTH);

    writeTriggerWidth(188.6);
    expect(readTriggerWidth()).toBe(189);

    localStorage.setItem(TRIGGER_WIDTH_KEY, 'not-a-number');
    expect(readTriggerWidth()).toBeNull();
  });

  it('handles unavailable localStorage without throwing', () => {
    jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });

    expect(readTriggerWidth()).toBeNull();
    expect(() => writeTriggerWidth(180)).not.toThrow();
  });

  it('identifies resolving vs settled, empty, error, refetch, and non-default endpoint states', () => {
    expect(isModelSelectorResolving({ ...baseInput, endpointsLoading: true })).toBe(true);
    expect(isModelSelectorResolving({ ...baseInput, startupLoading: true })).toBe(true);
    expect(isModelSelectorResolving({ ...baseInput, rolesFetching: true })).toBe(true);
    expect(isModelSelectorResolving({ ...baseInput, routeConversationPending: true })).toBe(true);

    // Empty deployment or failed endpoints query settles immediately instead of sticking in skeleton.
    expect(
      isModelSelectorResolving({
        ...baseInput,
        mappedEndpoints: [],
        modelsFetching: true,
      }),
    ).toBe(false);

    // Restored conversation endpoint settles once the endpoints query fails, while waiting if still loading.
    expect(
      isModelSelectorResolving({
        ...baseInput,
        selectedValues: { endpoint: 'anthropic', model: 'claude-sonnet-4-5', modelSpec: '' },
        chatSelection: { endpoint: 'anthropic', model: 'claude-sonnet-4-5', modelSpec: '' },
        mappedEndpoints: [],
        endpointsLoading: true,
      }),
    ).toBe(true);
    expect(
      isModelSelectorResolving({
        ...baseInput,
        selectedValues: { endpoint: 'anthropic', model: 'claude-sonnet-4-5', modelSpec: '' },
        chatSelection: { endpoint: 'anthropic', model: 'claude-sonnet-4-5', modelSpec: '' },
        mappedEndpoints: [],
        endpointsLoading: false,
      }),
    ).toBe(false);

    // Active models catalog fetch on cold load keeps resolving when endpoints exist.
    expect(isModelSelectorResolving({ ...baseInput, modelsFetching: true })).toBe(true);

    // 150ms handoff between live conversation selection and selectedValues stays resolving.
    expect(
      isModelSelectorResolving({
        ...baseInput,
        chatSelection: { endpoint: 'anthropic', model: 'claude-sonnet-4-5', modelSpec: '' },
      }),
    ).toBe(true);

    // Endpoint selected while models are still loading stays resolving; settles once loaded or failed.
    expect(
      isModelSelectorResolving({
        ...baseInput,
        selectedValues: { endpoint: 'anthropic', model: '', modelSpec: '' },
        chatSelection: { endpoint: 'anthropic', model: '', modelSpec: '' },
        mappedEndpoints: [
          { value: 'anthropic', label: 'Anthropic', hasModels: true, isLoading: true, icon: null },
        ],
      }),
    ).toBe(true);

    expect(
      isModelSelectorResolving({
        ...baseInput,
        selectedValues: { endpoint: 'anthropic', model: '', modelSpec: '' },
        chatSelection: { endpoint: 'anthropic', model: '', modelSpec: '' },
        mappedEndpoints: [
          {
            value: 'anthropic',
            label: 'Anthropic',
            hasModels: true,
            isLoading: false,
            isUnavailable: true,
            icon: null,
          },
        ],
      }),
    ).toBe(false);

    // Background refetch once settled never reverts to resolving.
    expect(
      isModelSelectorResolving({
        ...baseInput,
        selectedValues: { endpoint: 'openAI', model: 'gpt-4o', modelSpec: '' },
        chatSelection: { endpoint: 'openAI', model: 'gpt-4o', modelSpec: '' },
        rolesFetching: true,
        modelsFetching: true,
        routeConversationPending: true,
      }),
    ).toBe(false);

    // Agents wait while agent display name resolves under isLoading, then settle.
    expect(
      isModelSelectorResolving({
        ...baseInput,
        selectedValues: { endpoint: 'agents', model: 'agent_1', modelSpec: '' },
        chatSelection: { endpoint: 'agents', model: 'agent_1', modelSpec: '' },
        mappedEndpoints: [
          { value: 'agents', label: 'Agents', hasModels: true, isLoading: true, icon: null },
        ],
      }),
    ).toBe(true);
    expect(
      isModelSelectorResolving({
        ...baseInput,
        selectedValues: { endpoint: 'agents', model: 'agent_1', modelSpec: '' },
        chatSelection: { endpoint: 'agents', model: 'agent_1', modelSpec: '' },
        agentsMap: { agent_1: { id: 'agent_1', name: 'Researcher' } as never },
        mappedEndpoints: [
          { value: 'agents', label: 'Agents', hasModels: true, isLoading: true, icon: null },
        ],
      }),
    ).toBe(false);
  });

  it('reserves last-measured trigger width with skeleton placeholders while resolving and keeps icon slot fixed once settled', () => {
    writeTriggerWidth(184);
    const { container, rerender } = render(<ModelSelectorContent resolving />);
    const wrapper = container.firstElementChild as HTMLElement;
    const trigger = screen.getByTestId('model-selector-button');

    expect(trigger).toHaveAttribute('aria-busy', 'true');
    expect(wrapper).toHaveStyle({ width: '184px' });
    expect(screen.getByTestId('model-selector-skeleton')).toHaveClass('size-5', 'shrink-0');
    expect(trigger).toHaveTextContent('com_ui_select_model');

    jest.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      width: 196,
      height: 36,
      top: 0,
      left: 0,
      right: 196,
      bottom: 36,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    rerender(<ModelSelectorContent resolving={false} />);
    expect(trigger).not.toHaveAttribute('aria-busy');
    expect(wrapper.style.width).toBe('');
    expect(screen.queryByTestId('model-selector-skeleton')).not.toBeInTheDocument();
    expect(screen.getByTestId('provider-icon').parentElement).toHaveClass('size-5', 'shrink-0');
    const label = screen.getByText('claude-sonnet-4-5');
    expect(label).toHaveAttribute('dir', 'auto');
    expect(label).toHaveClass('min-w-0', 'truncate', 'text-start');
    expect(trigger).not.toHaveAttribute('dir');
    expect(readTriggerWidth()).toBe(196);
  });
});
