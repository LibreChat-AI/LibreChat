import React from 'react';
import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import type { UIResource } from 'librechat-data-provider';
import type { MCPAppFrameState } from '~/hooks/MCP';
import en from '~/locales/en/translation.json';
import { MCPAppFrame } from '../MCPAppFrame';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => (en as Record<string, string>)[key] ?? key,
}));

const resource = (uri = 'ui://app/one'): UIResource => ({
  resourceId: uri,
  uri,
  mimeType: 'text/html;profile=mcp-app',
  toolName: 'show_app',
});

const frameState = (overrides: Partial<MCPAppFrameState> = {}): MCPAppFrameState => ({
  iframeRef: { current: null },
  status: 'failed',
  kind: 'app',
  height: 320,
  attempt: 0,
  canRetry: true,
  sandboxUrl: 'https://sandbox.example/mcp',
  active: true,
  onSizeChanged: jest.fn(),
  onLoaded: jest.fn(),
  onTeardown: jest.fn(),
  onFailed: jest.fn(),
  onRetry: jest.fn(),
  ...overrides,
});

describe('MCPAppFrame', () => {
  it('stays mounted and busy while retrying, hints refresh if retry fails, recovers via keyboard, and clears on resource change', async () => {
    const user = userEvent.setup();
    const onRetry = jest.fn();
    const res = resource('ui://app/one');

    const { rerender } = render(
      <MCPAppFrame frame={frameState({ status: 'failed', attempt: 0, onRetry })} resource={res} />,
    );

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent("Couldn't load this interactive view");
    expect(alert).not.toHaveTextContent(en.com_ui_retry_refresh_hint);

    const retry = screen.getByRole('button', { name: 'Retry' });
    retry.focus();
    await user.keyboard('{Enter}');
    expect(onRetry).toHaveBeenCalledTimes(1);

    rerender(
      <MCPAppFrame
        frame={frameState({ status: 'loading', attempt: 1, canRetry: false, onRetry })}
        resource={res}
      />,
    );
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(retry).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();

    rerender(
      <MCPAppFrame
        frame={frameState({ status: 'timedOut', attempt: 1, canRetry: true, onRetry })}
        resource={res}
      />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent(
      "Couldn't load this interactive view in time",
    );
    expect(screen.getByRole('alert')).toHaveTextContent(en.com_ui_retry_refresh_hint);
    expect(retry).toHaveAttribute('aria-busy', 'false');

    rerender(
      <MCPAppFrame
        frame={frameState({ status: 'loading', attempt: 0, canRetry: false, onRetry })}
        resource={resource('ui://app/two')}
      />,
    );
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Loading interactive view');
  });

  it('omits Retry when canRetry is false', () => {
    render(
      <MCPAppFrame
        frame={frameState({ status: 'failed', canRetry: false, sandboxUrl: undefined })}
        resource={resource()}
      />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load this interactive view");
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });
});
