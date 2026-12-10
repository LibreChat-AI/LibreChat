import { Provider, createStore } from 'jotai';
import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import { sidebarPresentationAtom } from '~/store/sidebarPresentation';
import SidebarContent from './SidebarContent';

let mockConfigured: 'panel' | 'workspace' | undefined;
jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { interface: { sidebarPresentation: mockConfigured } } }),
}));
beforeEach(() => {
  localStorage.clear();
  mockConfigured = undefined;
});
it('persists the browser preference through keyboard interaction', async () => {
  const store = createStore();
  const user = userEvent.setup();
  render(
    <Provider store={store}>
      <SidebarContent />
    </Provider>,
  );
  const control = screen.getByRole('switch', { name: 'com_nav_sidebar_content' });
  expect(control).not.toBeChecked();
  expect(screen.queryByRole('button')).not.toBeInTheDocument();
  await user.tab();
  expect(control).toHaveFocus();
  await user.keyboard(' ');
  expect(control).toBeChecked();
  expect(store.get(sidebarPresentationAtom)).toBe('workspace');
  expect(JSON.parse(localStorage.getItem('sidebarPresentation') ?? 'null')).toBe('workspace');
});
it.each(['panel', 'workspace'] as const)(
  'locks the YAML value %s over browser preferences',
  async (configured) => {
    const store = createStore();
    store.set(sidebarPresentationAtom, configured === 'panel' ? 'workspace' : 'panel');
    mockConfigured = configured;
    render(
      <Provider store={store}>
        <SidebarContent />
      </Provider>,
    );
    const control = screen.getByRole('switch');
    expect(control).toBeDisabled();
    expect(screen.getByRole('button', { name: 'com_nav_sidebar_enforced' })).toBeInTheDocument();
    expect(control).toHaveAttribute('aria-checked', String(configured === 'workspace'));
    await userEvent.click(control);
    expect(store.get(sidebarPresentationAtom)).toBe(configured === 'panel' ? 'workspace' : 'panel');
  },
);
