import { Provider, createStore } from 'jotai';
import userEvent from '@testing-library/user-event';
import { act, render, screen, waitFor } from '@testing-library/react';
import { sidebarLabelsAtom, resolveSidebarLabels } from '~/store/sidebarLabels';
import SidebarLabels from './SidebarLabels';

let mockConfigured: boolean | undefined;
let mockLoading = false;

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({
    data: mockLoading ? undefined : { interface: { sidebarLabels: mockConfigured } },
    isLoading: mockLoading,
  }),
}));

describe('sidebar labels switch', () => {
  beforeEach(() => {
    localStorage.clear();
    mockConfigured = undefined;
    mockLoading = false;
  });

  it.each([true, false])('enforces configured %s over every browser preference', (configured) => {
    for (const preference of ['default', 'labels', 'icons'] as const) {
      expect(resolveSidebarLabels(preference, configured)).toBe(configured);
    }
  });

  it('uses the browser choice only when the deployment leaves the setting unset', () => {
    expect(resolveSidebarLabels('default')).toBe(false);
    expect(resolveSidebarLabels('labels')).toBe(true);
    expect(resolveSidebarLabels('icons')).toBe(false);
  });

  it('offers a named switch without a dropdown or description and saves keyboard changes', async () => {
    const user = userEvent.setup();
    const store = createStore();
    render(
      <Provider store={store}>
        <SidebarLabels />
      </Provider>,
    );
    const control = screen.getByRole('switch', { name: 'com_nav_sidebar_labels' });
    expect(control).not.toBeChecked();
    expect(control).not.toHaveAttribute('aria-describedby');
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(localStorage.getItem('sidebarLabels')).toBeNull();

    await user.tab();
    expect(control).toHaveFocus();
    await user.keyboard(' ');
    expect(control).toBeChecked();
    expect(store.get(sidebarLabelsAtom)).toBe('labels');
    expect(JSON.parse(localStorage.getItem('sidebarLabels') ?? 'null')).toBe('labels');
    await user.click(screen.getByText('com_nav_sidebar_labels'));
    expect(control).not.toBeChecked();
    expect(store.get(sidebarLabelsAtom)).toBe('icons');
    expect(JSON.parse(localStorage.getItem('sidebarLabels') ?? 'null')).toBe('icons');
  });

  it.each([true, false])(
    'disables the switch when the organization enforces %s',
    async (configured) => {
      const user = userEvent.setup();
      const store = createStore();
      store.set(sidebarLabelsAtom, configured ? 'icons' : 'labels');
      mockConfigured = configured;
      render(
        <Provider store={store}>
          <SidebarLabels />
        </Provider>,
      );
      const control = screen.getByRole('switch');
      expect(control).toBeDisabled();
      expect(screen.getByRole('button', { name: 'com_nav_sidebar_enforced' })).toBeInTheDocument();
      expect(control).toHaveAttribute('aria-checked', String(configured));
      await user.click(control);
      expect(control).toHaveAttribute('aria-checked', String(configured));
      expect(store.get(sidebarLabelsAtom)).toBe(configured ? 'icons' : 'labels');
    },
  );

  it('waits for configuration before allowing changes', () => {
    mockLoading = true;
    render(
      <Provider>
        <SidebarLabels />
      </Provider>,
    );
    expect(screen.getByRole('switch')).toBeDisabled();
  });

  it.each(['labels', 'icons'])('restores the saved %s choice', async (preference) => {
    localStorage.setItem('sidebarLabels', JSON.stringify(preference));
    render(
      <Provider>
        <SidebarLabels />
      </Provider>,
    );
    await waitFor(() =>
      expect(screen.getByRole('switch')).toHaveAttribute(
        'aria-checked',
        String(preference === 'labels'),
      ),
    );
  });

  it('responds to browser changes but keeps an enforced value until the policy is removed', async () => {
    const store = createStore();
    mockConfigured = true;
    const ui = (
      <Provider store={store}>
        <SidebarLabels />
      </Provider>
    );
    const { rerender } = render(ui);
    act(() =>
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: 'sidebarLabels',
          newValue: JSON.stringify('icons'),
          storageArea: localStorage,
        }),
      ),
    );
    await waitFor(() => expect(store.get(sidebarLabelsAtom)).toBe('icons'));
    expect(screen.getByRole('switch')).toBeChecked();
    mockConfigured = undefined;
    rerender(
      <Provider store={store}>
        <SidebarLabels />
      </Provider>,
    );
    expect(screen.getByRole('switch')).toBeEnabled();
    expect(screen.getByRole('switch')).not.toBeChecked();
  });
});
