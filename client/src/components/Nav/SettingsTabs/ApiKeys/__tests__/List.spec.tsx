import React from 'react';
import '@testing-library/jest-dom/extend-expect';
import {
  useGetAgentApiKeysQuery,
  useDeleteAgentApiKeyMutation,
} from 'librechat-data-provider/react-query';
import { render, fireEvent } from 'test/layout-test-utils';
import List from '../List';

jest.mock('librechat-data-provider/react-query', () => ({
  ...jest.requireActual('librechat-data-provider/react-query'),
  useGetAgentApiKeysQuery: jest.fn(),
  useDeleteAgentApiKeyMutation: jest.fn(),
}));

const mockQuery = useGetAgentApiKeysQuery as jest.Mock;
const mockDelete = useDeleteAgentApiKeyMutation as jest.Mock;

function renderList(props: Partial<React.ComponentProps<typeof List>> = {}) {
  return render(<List {...props} />);
}

describe('List', () => {
  beforeEach(() => {
    mockDelete.mockReturnValue({ mutateAsync: jest.fn(), isLoading: false });
    mockQuery.mockReturnValue({
      data: { keys: [] },
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: jest.fn(),
    });
  });

  it('shows an accessible loading indicator', () => {
    mockQuery.mockReturnValue({
      data: undefined,
      isLoading: true,
      isError: false,
      refetch: jest.fn(),
    });
    const { getByTestId, getByRole } = renderList();
    const status = getByRole('status');
    expect(status).toBe(getByTestId('api-keys-loading'));
    expect(status).toHaveTextContent('Loading...');
    const spinner = status.querySelector('svg.spinner');
    expect(spinner).toHaveAttribute('width', '24');
    expect(spinner).toHaveAttribute('height', '24');
  });

  it('shows the error state and retries', () => {
    const refetch = jest.fn();
    mockQuery.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      isFetching: false,
      refetch,
    });
    const { getByRole } = renderList();
    expect(getByRole('alert')).toHaveTextContent("Couldn't load API keys");
    fireEvent.click(getByRole('button', { name: 'Retry' }));
    expect(refetch).toHaveBeenCalled();
  });

  it('renders a semantic list of keys', () => {
    mockQuery.mockReturnValue({
      data: {
        keys: [
          { id: '1', name: 'Alpha', keyPrefix: 'lc-aaa', createdAt: '2026-01-01T00:00:00Z' },
          { id: '2', name: 'Beta', keyPrefix: 'lc-bbb', createdAt: '2026-02-01T00:00:00Z' },
        ],
      },
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: jest.fn(),
    });
    const { getByRole, getByText } = renderList();
    expect(getByRole('list', { name: 'Agent API keys' })).toBeInTheDocument();
    expect(getByText('Alpha')).toBeInTheDocument();
    expect(getByText('Beta')).toBeInTheDocument();
  });

  it('offers MCP access on each key only when the server says grants are in use', () => {
    const keys = [
      { id: '1', name: 'Alpha', keyPrefix: 'lc-aaa', createdAt: '2026-01-01T00:00:00Z' },
    ];
    const state = { isLoading: false, isError: false, isFetching: false, refetch: jest.fn() };
    mockQuery.mockReturnValue({ data: { keys }, ...state });
    const without = renderList();
    expect(without.queryByRole('button', { name: /MCP access/ })).not.toBeInTheDocument();
    without.unmount();
    mockQuery.mockReturnValue({ data: { keys, grants: true }, ...state });
    expect(
      renderList().getByRole('button', { name: 'MCP access for API key Alpha' }),
    ).toBeInTheDocument();
  });

  it('keeps showing cached keys when a background refetch fails', () => {
    mockQuery.mockReturnValue({
      data: {
        keys: [{ id: '1', name: 'Alpha', keyPrefix: 'lc-aaa', createdAt: '2026-01-01T00:00:00Z' }],
      },
      isLoading: false,
      isError: true,
      isFetching: false,
      refetch: jest.fn(),
    });
    const { getByText, queryByText } = renderList();
    expect(getByText('Alpha')).toBeInTheDocument();
    expect(queryByText("Couldn't load API keys")).not.toBeInTheDocument();
  });

  it('omits Retry on HTTP 403 and 404', () => {
    for (const status of [403, 404]) {
      mockQuery.mockReturnValue({
        data: undefined,
        isLoading: false,
        isError: true,
        isFetching: false,
        error: { isAxiosError: true, response: { status } },
        refetch: jest.fn(),
      });
      const { getByRole, queryByRole, unmount } = renderList();
      expect(getByRole('alert')).toHaveTextContent("Couldn't load API keys");
      expect(queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
      unmount();
    }
  });
});
