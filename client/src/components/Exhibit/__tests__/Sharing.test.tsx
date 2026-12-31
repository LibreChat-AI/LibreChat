import userEvent from '@testing-library/user-event';
import { dataService } from 'librechat-data-provider';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TArtifactView, TLiveCall, TStartupConfig } from 'librechat-data-provider';
import { RecordSharingContext } from '~/components/Sharing/container';
import Sharing from '../Sharing';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: { ...actual.dataService, getArtifact: jest.fn(), nameArtifactNotes: jest.fn() },
  };
});
let mockStartup: Partial<TStartupConfig>;
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: mockStartup }),
}));
jest.mock('../public/Section', () => ({ __esModule: true, default: () => null }));

const loaded = jest.mocked(dataService.getArtifact);
const call = (tool: string): TLiveCall => ({
  tool,
  server: 'warehouse',
  arguments: {},
  params: {},
});
const view = (calls: Record<string, TLiveCall>): TArtifactView => ({
  artifact: {
    _id: 'db-sales',
    kind: 'html',
    title: 'Sales',
    revision: 1,
    isLive: true,
    author: 'me',
    permissions: 15,
    currentVersion: 1,
    artifactId: 'sales',
    createdAt: '2026-12-01T09:00:00.000Z',
    updatedAt: '2026-12-01T09:00:00.000Z',
  },
  version: {
    number: 1,
    files: [],
    fileCount: 0,
    totalSize: 0,
    live: { calls },
    entry: 'index.html',
    createdBy: { user: 'me' },
    createdAt: '2026-12-01T09:00:00.000Z',
  },
});
const open = (isLive?: boolean, records = false) =>
  render(
    <QueryClientProvider
      client={new QueryClient({ logger: { log: () => {}, warn: () => {}, error: () => {} } })}
    >
      <RecordSharingContext.Provider value={records}>
        <Sharing artifactId="sales" kind="html" shown={1} isLive={isLive} />
      </RecordSharingContext.Provider>
    </QueryClientProvider>,
  );

beforeEach(() => {
  jest.clearAllMocks();
  mockStartup = { exhibitsLive: { cacheSeconds: 60, minRefreshSeconds: 60 } };
});

it('explains who can see and change records without looking for external tools', () => {
  open(true, true);
  expect(screen.getByText(/existing and future records/)).toHaveTextContent(
    /Contributors can add entries/,
  );
  expect(loaded).not.toHaveBeenCalled();
});

it('names the tools that a live page may call, with what is hidden in a name', async () => {
  loaded.mockResolvedValue(view({ sales: call('run_report'), odd: call('find\u202E') }));
  open(true);
  const items = await screen.findAllByRole('listitem');
  expect(items.map(({ textContent }) => textContent)).toEqual([
    'run_report (warehouse)',
    'findU+202E (warehouse)',
  ]);
});

it('says so when they cannot be loaded', async () => {
  loaded.mockRejectedValue(new Error('down'));
  open(true);
  expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load what it reads");
});

it('asks for nothing when the page has no live data, or while that is off', () => {
  open();
  mockStartup = {};
  open(true);
  expect(screen.queryByText(/gets live data/)).toBeNull();
  expect(loaded).not.toHaveBeenCalled();
});

describe('names on notes', () => {
  const change = jest.mocked(dataService.nameArtifactNotes);
  const names = () => screen.getByRole('switch', { name: 'Notes show names' });
  const { artifact } = view({});

  it('are offered only where notes can be kept', () => {
    open();
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('are on, and turned off and on at once', async () => {
    mockStartup = { exhibitsNotes: true };
    change.mockResolvedValueOnce({ ...artifact, hidesNames: true });
    open();
    expect(names()).toBeChecked();
    expect(names()).toHaveAccessibleDescription(/sees who wrote/);
    await userEvent.click(names());
    expect(change).toHaveBeenLastCalledWith('sales', false);
    await waitFor(() => expect(names()).toBeEnabled());
    expect(names()).not.toBeChecked();
    expect(names()).toHaveAccessibleDescription(/others can still guess/);
    change.mockResolvedValueOnce(artifact);
    await userEvent.click(names());
    expect(change).toHaveBeenLastCalledWith('sales', true);
    await waitFor(() => expect(names()).toBeChecked());
  });

  it('stay as they were when that fails', async () => {
    mockStartup = { exhibitsNotes: true };
    change.mockRejectedValueOnce(new Error('down'));
    open();
    await userEvent.click(names());
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be saved');
    expect(names()).toBeChecked();
  });
});
