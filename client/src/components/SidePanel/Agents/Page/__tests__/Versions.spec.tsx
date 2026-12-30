import '@testing-library/jest-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import type { VersionContext } from '../../Version/types';
import en from '~/locales/en/translation.json';
import Versions from '../Versions';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${Object.values(values).join(',')}` : key,
}));

const emptyContext: VersionContext = {
  versions: [],
  versionIds: [],
  currentAgent: null,
  selectedAgentId: 'agent-1',
  activeVersion: null,
};

const loadedContext: VersionContext = {
  versions: [
    { name: 'Agent v2', updatedAt: '2026-12-20T10:00:00.000Z' },
    { name: 'Agent v1', updatedAt: '2026-12-19T10:00:00.000Z' },
  ],
  versionIds: [
    {
      id: 0,
      originalIndex: 1,
      version: { name: 'Agent v2', updatedAt: '2026-12-20T10:00:00.000Z' },
      isActive: true,
    },
    {
      id: 1,
      originalIndex: 0,
      version: { name: 'Agent v1', updatedAt: '2026-12-19T10:00:00.000Z' },
      isActive: false,
    },
  ],
  currentAgent: { name: 'Agent v2', description: null, instructions: null },
  selectedAgentId: 'agent-1',
  activeVersion: { name: 'Agent v2', updatedAt: '2026-12-20T10:00:00.000Z' },
};

describe('Page Versions', () => {
  it('shows inline error on first load failure, stays busy during retry, and recovers to versions or empty', () => {
    const retry = jest.fn();
    const { rerender } = render(
      <Versions
        context={emptyContext}
        count={null}
        pending={false}
        failure={{
          error: { isAxiosError: true, response: { status: 503 } },
          isRetrying: false,
          retry,
        }}
        restore={jest.fn()}
      />,
    );

    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_agent_version_error');
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(retry).toHaveBeenCalledTimes(1);

    rerender(
      <Versions
        context={emptyContext}
        count={null}
        pending={false}
        failure={{
          error: { isAxiosError: true, response: { status: 503 } },
          isRetrying: true,
          retry,
        }}
        restore={jest.fn()}
      />,
    );
    const busy = screen.getByRole('button', { name: en.com_agents_error_retrying });
    expect(busy).toHaveAttribute('aria-busy', 'true');
    fireEvent.click(busy);
    expect(retry).toHaveBeenCalledTimes(1);

    rerender(
      <Versions
        context={loadedContext}
        count="2 versions"
        pending={false}
        failure={null}
        restore={jest.fn()}
      />,
    );
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /com_ui_agent_version_history/ }),
    ).toBeInTheDocument();

    rerender(
      <Versions
        context={emptyContext}
        count={null}
        pending={false}
        failure={null}
        restore={jest.fn()}
      />,
    );
    expect(screen.getByRole('status')).toHaveTextContent('com_ui_agent_version_empty');
  });

  it('keeps loaded versions visible beside the inline error when a refresh fails', () => {
    const retry = jest.fn();
    render(
      <Versions
        context={loadedContext}
        count="2 versions"
        pending={false}
        failure={{
          error: { isAxiosError: true, response: { status: 500 } },
          isRetrying: false,
          retry,
        }}
        restore={jest.fn()}
      />,
    );

    expect(
      screen.getByRole('button', { name: /com_ui_agent_version_history/ }),
    ).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_agent_version_error');
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it.each([403, 404])('offers no Retry for HTTP %i version failures', (status) => {
    render(
      <Versions
        context={emptyContext}
        count={null}
        pending={false}
        failure={{
          error: { isAxiosError: true, response: { status } },
          isRetrying: false,
          retry: jest.fn(),
        }}
        restore={jest.fn()}
      />,
    );

    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_agent_version_error');
    expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();
  });
});
