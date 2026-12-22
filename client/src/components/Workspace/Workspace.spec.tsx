import { Provider, createStore } from 'jotai';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { ReactNode } from 'react';
import { sidebarPresentationAtom } from '~/store/sidebarPresentation';
import Workspace from './Workspace';

let mockConfigured: 'workspace' | 'panel' | undefined;
let mockLoading = false;
let mockMobile = false;
const mockPanel = jest.fn(() => <h1>{'Allowed panel'}</h1>);

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({
    data: { interface: { sidebarPresentation: mockConfigured } },
    isLoading: mockLoading,
  }),
}));
jest.mock('~/hooks/Nav/useUnifiedSidebarLinks', () => ({
  __esModule: true,
  default: () => [
    { id: 'skills', title: 'com_ui_skills', Component: mockPanel },
    { id: 'parameters', title: 'com_sidepanel_parameters', bar: false, Component: mockPanel },
  ],
}));
jest.mock('./Host', () => ({
  __esModule: true,
  default: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
jest.mock('~/hooks/Nav/useDrawerViewport', () => ({ __esModule: true, default: () => mockMobile }));
jest.mock('./Toggle', () => ({ __esModule: true, default: () => null }));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  usePageTitle: jest.fn(),
}));

function mount(section = 'skills', preference: 'workspace' | 'panel' = 'panel') {
  const store = createStore();
  store.set(sidebarPresentationAtom, preference);
  return render(
    <Provider store={store}>
      <MemoryRouter initialEntries={[`/workspace/${section}`]}>
        <Routes>
          <Route path="/workspace/:section" element={<Workspace />} />
          <Route path="/c/new" element={<h1>{'Chat'}</h1>} />
        </Routes>
      </MemoryRouter>
    </Provider>,
  );
}

describe('workspace routes', () => {
  beforeEach(() => {
    mockConfigured = undefined;
    mockLoading = false;
    mockMobile = false;
    mockPanel.mockClear();
  });
  it('opens permitted sections when YAML enables workspace mode', () => {
    mockConfigured = 'workspace';
    mount();
    expect(screen.getByRole('heading', { name: 'Allowed panel' })).toBeInTheDocument();
  });
  it('does not mount a forbidden or unknown component', () => {
    mockConfigured = 'workspace';
    mount('unknown');
    expect(mockPanel).not.toHaveBeenCalled();
    expect(screen.getByText('com_ui_no_read_access')).toBeInTheDocument();
  });
  it('enforces YAML panel mode over an old browser preference', () => {
    mockConfigured = 'panel';
    mount('skills', 'workspace');
    expect(screen.getByRole('heading', { name: 'Chat' })).toBeInTheDocument();
    expect(mockPanel).not.toHaveBeenCalled();
  });
  it('permits the browser choice when YAML is unset', () => {
    mount('skills', 'workspace');
    expect(mockPanel).toHaveBeenCalled();
  });
  it('waits for configuration before mounting feature data readers', () => {
    mockLoading = true;
    mount();
    expect(mockPanel).not.toHaveBeenCalled();
    expect(screen.getByRole('status')).toHaveTextContent('com_ui_loading');
  });

  describe('header bar', () => {
    beforeEach(() => {
      mockConfigured = 'workspace';
    });
    it('draws the bar for a section that puts search and actions in it', () => {
      const { container } = mount('skills');
      expect(container.querySelector('[data-workspace-bar]')).not.toBeNull();
    });
    it('draws no empty bar for a section with nothing for it, and keeps its title', () => {
      const { container } = mount('parameters');
      expect(container.querySelector('header')).toBeNull();
      expect(
        screen.getByRole('heading', { level: 1, name: 'com_sidepanel_parameters' }),
      ).toBeInTheDocument();
    });
    it('keeps the bar on a phone, where the sidebar toggle sits in it', () => {
      mockMobile = true;
      const { container } = mount('parameters');
      expect(container.querySelector('[data-workspace-bar]')).not.toBeNull();
    });
  });
});
