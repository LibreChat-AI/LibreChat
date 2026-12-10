import React from 'react';
import * as Ariakit from '@ariakit/react';
import '@testing-library/jest-dom/extend-expect';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { MCPServerDefinition } from '~/hooks/MCP/useMCPServerManager';
import MCPServerMenuItem from '../MCPServerMenuItem';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

jest.mock('@librechat/client', () => {
  const actual = jest.requireActual('@librechat/client');
  return {
    ...actual,
    MCPIcon: () => <span />,
    CustomIcon: () => null,
  };
});

jest.mock('../MCPServerStatusIcon', () => ({
  __esModule: true,
  default: () => null,
}));

const LONG_DESCRIPTION =
  'Allows searching the university website, directory, and course catalog across departments';

const renderMenuItem = (description?: string, onToggle = jest.fn()) => {
  const server = {
    serverName: 'uni-search',
    config: { title: 'Uni Search', description },
    effectivePermissions: 0,
  } as unknown as MCPServerDefinition;

  return {
    onToggle,
    ...render(
      <Ariakit.MenuProvider defaultOpen>
        <Ariakit.Menu>
          <MCPServerMenuItem server={server} isSelected={false} onToggle={onToggle} />
        </Ariakit.Menu>
      </Ariakit.MenuProvider>,
    ),
  };
};

describe('MCPServerMenuItem', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    act(() => {
      jest.runOnlyPendingTimers();
    });
    jest.useRealTimers();
  });

  const settle = (ms: number) =>
    act(async () => {
      jest.advanceTimersByTime(ms);
    });

  const setOverflow = (el: HTMLElement, truncated: boolean) => {
    Object.defineProperty(el, 'clientWidth', { value: 180, configurable: true });
    Object.defineProperty(el, 'scrollWidth', { value: truncated ? 340 : 120, configurable: true });
    Object.defineProperty(el, 'clientHeight', { value: 16, configurable: true });
    Object.defineProperty(el, 'scrollHeight', { value: 16, configurable: true });
  };

  test('keeps the description non-focusable, links it with aria-describedby, and toggles on click', () => {
    const { onToggle } = renderMenuItem(LONG_DESCRIPTION);
    const item = screen.getByRole('menuitemcheckbox');
    const desc = screen.getByText(LONG_DESCRIPTION);

    expect(desc).not.toHaveAttribute('tabindex');
    expect(item).toHaveAttribute('aria-describedby', desc.id);

    fireEvent.click(desc);
    expect(onToggle).toHaveBeenCalledWith('uni-search');
  });

  test('shows a tooltip on hover only when the description is truncated', async () => {
    renderMenuItem(LONG_DESCRIPTION);
    const desc = screen.getByText(LONG_DESCRIPTION);

    setOverflow(desc, false);
    fireEvent.mouseEnter(desc);
    fireEvent.mouseMove(desc, { screenX: 20, screenY: 20 });
    await settle(1000);
    expect(screen.queryByRole('tooltip')).toBeNull();

    fireEvent.mouseLeave(desc);
    setOverflow(desc, true);
    fireEvent.mouseEnter(desc);
    fireEvent.mouseMove(desc, { screenX: 40, screenY: 40 });
    await settle(600);
    expect(screen.getByRole('tooltip')).toHaveTextContent(LONG_DESCRIPTION);
  });

  test('omits description and aria-describedby when description is blank', () => {
    const { container } = renderMenuItem('   ');
    const item = screen.getByRole('menuitemcheckbox');

    expect(container.querySelector('p')).toBeNull();
    expect(item).not.toHaveAttribute('aria-describedby');
  });
});
