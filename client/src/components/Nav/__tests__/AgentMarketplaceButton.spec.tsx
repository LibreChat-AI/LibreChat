import React from 'react';
import { createStore, Provider } from 'jotai';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

let mockShowMarketplace = true;

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useShowMarketplace: () => mockShowMarketplace,
}));

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  Button: ({
    children,
    asChild: _asChild,
    ...props
  }: React.ComponentProps<'button'> & { asChild?: boolean }) => (
    <button {...props}>{children}</button>
  ),
  TooltipAnchor: ({ render: trigger }: { render: React.ReactNode }) => trigger,
}));

import { leaveGuardAtom } from '~/components/Workspace/Page/guard';
import AgentMarketplaceButton from '../AgentMarketplaceButton';

const renderButton = (layout?: 'icon' | 'row' | 'labels') =>
  render(<AgentMarketplaceButton layout={layout} />, { wrapper: MemoryRouter });

describe('AgentMarketplaceButton', () => {
  afterEach(() => {
    mockShowMarketplace = true;
    cleanup();
  });

  it('asks an editor with unsaved edits before it leaves for the marketplace', () => {
    const asked: Array<() => void> = [];
    const store = createStore();
    store.set(leaveGuardAtom, () => (go: () => void) => asked.push(go));
    let path = '';
    function Where() {
      path = useLocation().pathname;
      return null;
    }
    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/workspace/schedules']}>
          <AgentMarketplaceButton />
          <Where />
        </MemoryRouter>
      </Provider>,
    );
    fireEvent.click(screen.getByTestId('nav-agents-marketplace-button'));
    expect(path).toBe('/workspace/schedules');
    expect(asked).toHaveLength(1);
  });

  it('routes to the marketplace', () => {
    renderButton();

    expect(screen.getByTestId('nav-agents-marketplace-button')).toHaveAttribute(
      'href',
      '/workspace/marketplace',
    );
  });

  it('shows itself as the current destination on any marketplace page, and leads back to browse', () => {
    let path = '';
    function Where() {
      path = useLocation().pathname;
      return null;
    }
    render(
      <MemoryRouter initialEntries={['/workspace/marketplace/review']}>
        <AgentMarketplaceButton />
        <Where />
      </MemoryRouter>,
    );
    const entry = screen.getByTestId('nav-agents-marketplace-button');
    expect(entry).toHaveAttribute('aria-current', 'page');
    fireEvent.click(entry);
    expect(path).toBe('/workspace/marketplace');
  });

  /** The drawer is the only sidebar surface on small screens, so this row is the
   *  one route to `/workspace/marketplace` there. */
  it('shows its own label as a row, and leans on the tooltip as an icon', () => {
    renderButton('row');
    expect(screen.getByText('com_agents_marketplace')).toBeInTheDocument();
    expect(screen.getByTestId('nav-agents-marketplace-button')).not.toHaveAttribute('aria-label');

    cleanup();

    renderButton('icon');
    expect(screen.getByText('com_agents_marketplace')).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByTestId('nav-agents-marketplace-button')).toHaveAttribute(
      'aria-label',
      'com_agents_marketplace',
    );
  });

  /** A deployment without marketplace access is left with no gap, in either layout. */
  it('omits itself without marketplace access', () => {
    mockShowMarketplace = false;

    for (const layout of ['icon', 'row', 'labels'] as const) {
      const { container } = renderButton(layout);
      expect(container).toBeEmptyDOMElement();
      cleanup();
    }
  });

  it('allows full marketplace names to wrap in desktop labeled mode', () => {
    renderButton('labels');
    expect(screen.getByText('com_agents_marketplace')).toHaveAttribute(
      'data-sidebar-navigation-label',
    );
    expect(screen.getByText('com_agents_marketplace')).toHaveAttribute('aria-hidden', 'false');
    expect(screen.getByText('com_agents_marketplace')).not.toHaveClass('truncate');
  });
});
