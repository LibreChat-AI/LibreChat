import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import type { Endpoint, SelectedValues } from '~/common';
import { EndpointItem } from '../EndpointItem';

const mockHandleSelectEndpoint = jest.fn();
const mockHandleOpenKeyDialog = jest.fn();
const mockSetEndpointSearchValue = jest.fn();

let mockSelectedValues: SelectedValues = { endpoint: '', model: '', modelSpec: '' };

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useFavorites: () => ({
    isFavoriteModel: () => false,
    toggleFavoriteModel: jest.fn(),
    isFavoriteAgent: () => false,
    toggleFavoriteAgent: jest.fn(),
  }),
}));

jest.mock('~/components/Chat/Menus/Endpoints/ModelSelectorContext', () => ({
  useModelSelectorContext: () => ({
    agentsMap: undefined,
    modelSpecs: [],
    selectedValues: mockSelectedValues,
    endpointSearchValues: {},
    handleOpenKeyDialog: mockHandleOpenKeyDialog,
    handleSelectEndpoint: mockHandleSelectEndpoint,
    setEndpointSearchValue: mockSetEndpointSearchValue,
    endpointRequiresUserKey: () => false,
  }),
}));

jest.mock('~/components/Chat/Menus/Endpoints/CustomMenu', () => {
  const React = jest.requireActual<typeof import('react')>('react');

  return {
    CustomMenu: ({ children, label }: { children?: React.ReactNode; label?: React.ReactNode }) =>
      React.createElement('div', null, label, children),
    CustomMenuItem: React.forwardRef(function MockMenuItem(
      { children, ...rest }: { children?: React.ReactNode },
      ref: React.Ref<HTMLButtonElement>,
    ) {
      return React.createElement('button', { ref, type: 'button', ...rest }, children);
    }),
    CustomMenuSeparator: () => React.createElement('hr'),
  };
});

const disabledAgentsEndpoint: Endpoint = {
  value: 'agents',
  label: 'My Agents',
  hasModels: false,
  icon: null,
};

const customEndpoint: Endpoint = {
  value: 'custom',
  label: 'Custom',
  hasModels: false,
  icon: null,
};

describe('EndpointItem', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSelectedValues = { endpoint: '', model: '', modelSpec: '' };
  });

  it('does not render agents as a leaf endpoint when no selectable rows exist', () => {
    render(<EndpointItem endpoint={disabledAgentsEndpoint} endpointIndex={0} />);

    expect(screen.queryByText('My Agents')).not.toBeInTheDocument();
    expect(mockHandleSelectEndpoint).not.toHaveBeenCalled();
  });

  it('explains an endpoint whose address the server refuses, and does not select it', () => {
    render(<EndpointItem endpoint={{ ...customEndpoint, isBlocked: true }} endpointIndex={0} />);

    const row = screen.getByRole('button', { name: /Custom/ });
    expect(row).toHaveTextContent('com_error_endpoint_address_blocked');
    expect(row).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(row);
    expect(mockHandleSelectEndpoint).not.toHaveBeenCalled();
  });

  it('keeps non-agent endpoints without models selectable', () => {
    render(<EndpointItem endpoint={customEndpoint} endpointIndex={0} />);

    fireEvent.click(screen.getByRole('button', { name: 'Custom' }));

    expect(mockHandleSelectEndpoint).toHaveBeenCalledWith(customEndpoint);
  });

  it('renders a single retryable option for an unavailable model list without nested buttons', () => {
    const onRetry = jest.fn();
    render(
      <EndpointItem
        endpoint={{
          value: 'anthropic',
          label: 'Anthropic',
          hasModels: true,
          isUnavailable: true,
          onRetry,
          icon: null,
        }}
        endpointIndex={0}
      />,
    );

    const option = screen.getByRole('button', { name: /com_error_models_not_loaded/ });
    expect(option).toHaveTextContent('com_ui_retry');
    expect(option.querySelector('button')).toBeNull();

    fireEvent.click(option, { detail: 1 });
    fireEvent.click(option, { detail: 2 });
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('omits Retry when the unavailable endpoint cannot be retried and keeps loaded models visible', () => {
    render(
      <EndpointItem
        endpoint={{
          value: 'agents',
          label: 'Agents',
          hasModels: true,
          isUnavailable: true,
          models: [{ name: 'agent-1' }],
          agentNames: { 'agent-1': 'Research' },
          icon: null,
        }}
        endpointIndex={0}
      />,
    );

    const option = screen.getByRole('button', { name: /com_ui_agents_load_error/ });
    expect(option).toHaveAttribute('aria-disabled', 'true');
    expect(option).not.toHaveTextContent('com_ui_retry');
    expect(screen.getByText('Research')).toBeInTheDocument();
  });
});
