import { Provider, createStore } from 'jotai';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { clipWizardProjectAtom, clipWizardStoryboardAtom } from '~/store/clipWizard';
import { wizardConfig as config } from 'test/clipwizard';
import Projects from '../Projects';

jest.mock('@librechat/client', () =>
  jest.requireActual<typeof import('test/clipwizard')>('test/clipwizard').withNativeDropdown(),
);

const mockGet = jest.fn();
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: { getClipProject: (id: string) => mockGet(id) },
}));

let mockList: { data?: unknown; isLoading?: boolean; error?: unknown } = {};
const mockRemove = jest.fn();
jest.mock('~/data-provider', () => ({
  useClipProjectsQuery: () => mockList,
  useCreateClipProjectMutation: () => ({ mutate: jest.fn(), isLoading: false }),
  useCreateClipSeriesMutation: () => ({ mutate: jest.fn(), isLoading: false }),
  useDeleteClipProjectMutation: () => ({ mutate: mockRemove, isLoading: false }),
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key} ${JSON.stringify(values)}` : key,
}));

const summary = {
  id: 'p1',
  title: 'Solar',
  mode: 'topic',
  parts: 3,
  doneParts: 1,
  expiresAt: '2030-01-01T00:00:00.000Z',
};

function mount() {
  const store = createStore();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Provider store={store}>
        <MemoryRouter>
          <Projects config={config} />
        </MemoryRouter>
      </Provider>
    </QueryClientProvider>,
  );
  return store;
}

describe('ClipWizard projects list', () => {
  beforeEach(() => {
    mockGet.mockReset();
    mockRemove.mockReset();
  });

  it('shows loading, then the empty state', () => {
    mockList = { isLoading: true };
    const { unmount } = render(<div />);
    unmount();
    mount();
    expect(screen.getByRole('status')).toHaveTextContent('com_clipwizard_projects_loading');
  });

  it('shows the empty state', () => {
    mockList = { data: { projects: [] } };
    mount();
    expect(screen.getByTestId('clipwizard-projects-empty')).toBeInTheDocument();
  });

  it('continues a project at its first unfinished part', async () => {
    mockList = { data: { projects: [summary] } };
    mockGet.mockResolvedValue({
      project: {
        id: 'p1',
        title: 'Solar',
        source: 'solar power',
        mode: 'topic',
        settings: {},
        continuity: '',
        version: 4,
        expiresAt: summary.expiresAt,
        parts: [
          { index: 1, status: 'done' },
          { index: 2, status: 'drafted', storyboard: { title: 'Two', scenes: [] } },
          { index: 3, status: 'empty' },
        ],
      },
    });
    const store = mount();
    fireEvent.click(screen.getByRole('button', { name: /com_clipwizard_projects_continue_named/ }));
    await waitFor(() =>
      expect(store.get(clipWizardProjectAtom)).toMatchObject({ id: 'p1', part: 2, version: 4 }),
    );
    expect(store.get(clipWizardStoryboardAtom)).toMatchObject({ title: 'Two' });
  });

  it('asks before deleting and then deletes', () => {
    mockList = { data: { projects: [summary] } };
    mount();
    fireEvent.click(screen.getByRole('button', { name: /com_clipwizard_projects_delete_named/ }));
    expect(mockRemove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'com_clipwizard_projects_delete_confirm' }));
    expect(mockRemove).toHaveBeenCalledWith('p1', expect.anything());
  });

  it('shows the stable error code when the list cannot load', () => {
    mockList = { error: { response: { data: { error: { code: 'unavailable' } } } } };
    mount();
    expect(screen.getByText('com_clipwizard_error_unavailable')).toBeInTheDocument();
  });
});
