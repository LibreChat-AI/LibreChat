import { AxiosError, AxiosHeaders } from 'axios';
import userEvent from '@testing-library/user-event';
import { PermissionBits, dataService } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import type { TArtifactEntry, TArtifactListParams, TStartupConfig } from 'librechat-data-provider';
import type { AxiosResponse } from 'axios';
import { WorkspaceContext } from '~/components/Workspace/presentation';
import { PublicLinksContext } from '../../public/offer';
import Unarchive from '../Unarchive';
import Library from '../Library';
import Gate from '../Gate';

/** Only the requests are replaced; the module's exports cannot be spied on. */
jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  const replaced = {
    getArtifact: jest.fn(),
    copyArtifact: jest.fn(),
    listArtifacts: jest.fn(),
    updateArtifact: jest.fn(),
    deleteArtifact: jest.fn(),
    getArtifactExposure: jest.fn(),
    archiveArtifact: jest.fn(),
    withdrawArtifactLink: jest.fn(),
  };
  return { ...actual, dataService: { ...actual.dataService, ...replaced } };
});
jest.mock('~/components/Sharing', () => ({
  GenericGrantAccessDialog: ({
    resourceDbId,
    onGrantAccess,
  }: {
    resourceDbId: string;
    onGrantAccess?: () => void;
  }) => (
    <div role="dialog">
      {`Share ${resourceDbId}`}
      <button type="button" aria-label="Save sharing" onClick={onGrantAccess} />
    </div>
  ),
}));
let mockStartup: Partial<TStartupConfig>;
jest.mock('~/data-provider', () => ({
  ...jest.requireActual('~/data-provider'),
  useGetStartupConfig: () => ({ data: mockStartup }),
}));
let mockCanShare: boolean;
jest.mock('~/hooks/Sharing/useShareScopes', () => ({
  __esModule: true,
  default: () => ({ canShare: mockCanShare }),
}));
let mockMayCreate: boolean;
jest.mock('~/hooks/Roles/useHasAccess', () => ({ __esModule: true, default: () => mockMayCreate }));
let mockAccess: { loaded: boolean; canUse: boolean; publicLinks: boolean };
jest.mock('../access', () => ({ __esModule: true, default: () => mockAccess }));
jest.mock('~/components/Workspace/Shell', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
}));
const mockToast = jest.fn();
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockToast }),
}));
const mockCopy = jest.fn((_text: string) => true);
jest.mock('copy-to-clipboard', () => ({
  __esModule: true,
  default: (text: string) => mockCopy(text),
}));

const listed = jest.mocked(dataService.listArtifacts);
const loaded = jest.mocked(dataService.getArtifact);
const copied = jest.mocked(dataService.copyArtifact);
const updated = jest.mocked(dataService.updateArtifact);
const deleted = jest.mocked(dataService.deleteArtifact);
const exposure = jest.mocked(dataService.getArtifactExposure);
const archived = jest.mocked(dataService.archiveArtifact);
const unlinked = jest.mocked(dataService.withdrawArtifactLink);

const { VIEW, EDIT, DELETE, SHARE } = PermissionBits;
const OWNER = VIEW | EDIT | DELETE | SHARE;

const entry = (name: string, more: Partial<TArtifactEntry> = {}): TArtifactEntry => ({
  _id: `db-${name}`,
  kind: 'html',
  title: name,
  revision: 4,
  author: 'me',
  artifactId: name,
  currentVersion: 2,
  permissions: OWNER,
  createdAt: '2026-12-01T09:00:00.000Z',
  updatedAt: '2026-12-01T09:00:00.000Z',
  ...more,
});

function refusal(status: number, data: object = {}): AxiosError {
  const config = { headers: new AxiosHeaders() };
  const response: AxiosResponse = { status, data, config, headers: {}, statusText: '' };
  return new AxiosError('failed', undefined, config, undefined, response);
}

/** The day of its last change, as the row shows it. */
const dated = (link: HTMLElement) => link.querySelector('time')?.textContent;

let address: string;
function Address() {
  const { pathname, search } = useLocation();
  address = `${pathname}${search}`;
  return null;
}

const open = (path = '/workspace/artifacts', page = <Library />) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <WorkspaceContext.Provider value={true}>
          <Address />
          <Routes>
            <Route path="/workspace/artifacts" element={page} />
            <Route path="*" element={null} />
          </Routes>
        </WorkspaceContext.Provider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return client;
};

const choose = async (title: string, item: string) => {
  await userEvent.click(await screen.findByRole('button', { name: `Options for ${title}` }));
  await userEvent.click(await screen.findByRole('menuitem', { name: item }));
};
const asked = (): TArtifactListParams | undefined => listed.mock.lastCall?.[0];

beforeEach(() => {
  exposure.mockResolvedValue({ waiting: 'no' });
  jest.clearAllMocks();
  mockStartup = {};
  mockCanShare = true;
  mockMayCreate = false;
  mockAccess = { loaded: true, canUse: true, publicLinks: false };
  listed.mockResolvedValue({ data: [entry('Garden')], nextCursor: null });
  loaded.mockResolvedValue({ artifact: entry('Garden'), version: null });
});

it('marks the ones whose page reads live data, while that is on', async () => {
  mockStartup = { exhibitsLive: { cacheSeconds: 60, minRefreshSeconds: 60 } };
  listed.mockResolvedValue({
    data: [entry('Garden'), entry('Sales', { isLive: true })],
    nextCursor: null,
  });
  open();
  expect(await screen.findByRole('link', { name: 'Sales' })).toHaveAccessibleDescription(
    /Live data/,
  );
  expect(screen.getByRole('link', { name: 'Garden' })).not.toHaveAccessibleDescription(/Live data/);
  cleanup();
  mockStartup = {};
  open();
  expect(await screen.findByRole('link', { name: 'Sales' })).not.toHaveAccessibleDescription(
    /Live data/,
  );
});

it('lists what the person made, and opens it at its own address', async () => {
  open();
  const link = await screen.findByRole('link', { name: 'Garden' });
  expect(link).toHaveAttribute('href', '/a/Garden');
  expect(dated(link)).toBeTruthy();
  expect(link).toHaveAccessibleDescription(`HTML · Version 2 ${dated(link)}`);
  expect(asked()).toEqual({ scope: 'mine', archived: false });
  expect(listed).toHaveBeenCalledTimes(1);
});

it('keeps the tab in the address and never shows the entries of another one', async () => {
  open();
  await screen.findByRole('link', { name: 'Garden' });
  listed.mockReturnValueOnce(new Promise(() => {}));
  await userEvent.click(screen.getByRole('tab', { name: 'Shared with me' }));
  expect(address).toBe('/workspace/artifacts?tab=shared');
  expect(asked()).toEqual({ scope: 'shared', archived: false });
  expect(screen.queryByRole('link', { name: 'Garden' })).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole('tab', { name: 'Archived' }));
  expect(asked()).toEqual({ scope: 'all', archived: true });
  await userEvent.click(screen.getByRole('tab', { name: 'Mine' }));
  expect(address).toBe('/workspace/artifacts');
});

it('says whose a shared artifact is, and when it is shared with everyone', async () => {
  const data = [
    entry('Plan', { owner: 'Ana', permissions: VIEW }),
    entry('Menu', { owner: 'Ben', everyone: true, permissions: VIEW }),
    entry('Old', { permissions: VIEW }),
  ];
  listed.mockResolvedValue({ data, nextCursor: null });
  open('/workspace/artifacts?tab=shared');
  const link = await screen.findByRole('link', { name: 'Plan' });
  const day = dated(link);
  expect(link).toHaveAccessibleDescription(`HTML · Version 2 · Ana ${day}`);
  expect(screen.getByRole('link', { name: 'Menu' })).toHaveAccessibleDescription(
    `HTML · Version 2 · Ben All users ${day}`,
  );
  expect(screen.getByRole('link', { name: 'Old' })).toHaveAccessibleDescription(
    `HTML · Version 2 ${day}`,
  );
});

it('marks the ones that a public link opens, except while they are archived', async () => {
  const data = [
    entry('Plan', { isLinked: true }),
    entry('Menu', { isLinked: true, everyone: true }),
    entry('Old', { isLinked: true, archivedAt: '2026-12-02T09:00:00.000Z' }),
  ];
  listed.mockResolvedValue({ data, nextCursor: null });
  open();
  const link = await screen.findByRole('link', { name: 'Plan' });
  const day = dated(link);
  expect(link).toHaveAccessibleDescription(`HTML · Version 2 Public link ${day}`);
  expect(screen.getByRole('link', { name: 'Menu' })).toHaveAccessibleDescription(
    `HTML · Version 2 All users Public link ${day}`,
  );
  expect(screen.getByRole('link', { name: 'Old' })).toHaveAccessibleDescription(
    `HTML · Version 2 ${day}`,
  );
});

it('searches once after typing, keeps the search in the address and can clear it', async () => {
  open();
  await screen.findByRole('link', { name: 'Garden' });
  listed.mockResolvedValue({ data: [], nextCursor: null });
  await userEvent.type(screen.getByRole('textbox', { name: 'Search artifacts' }), ' rose ');
  expect(await screen.findByText('No artifact has this in its title')).toBeInTheDocument();
  expect(listed).toHaveBeenCalledTimes(2);
  expect(asked()).toEqual({ scope: 'mine', archived: false, query: 'rose' });
  expect(address).toBe('/workspace/artifacts?q=rose');
  listed.mockResolvedValue({ data: [entry('Garden')], nextCursor: null });
  const clear = screen.getByRole('textbox', { name: 'Search artifacts' });
  await userEvent.clear(clear);
  expect(await screen.findByRole('link', { name: 'Garden' })).toBeInTheDocument();
  expect(address).toBe('/workspace/artifacts');
  expect(screen.getByRole('textbox', { name: 'Search artifacts' })).toHaveValue('');
});

it('begins with the search of the address', async () => {
  open('/workspace/artifacts?q=rose&tab=archived');
  expect(await screen.findByRole('textbox', { name: 'Search artifacts' })).toHaveValue('rose');
  expect(asked()).toEqual({ scope: 'all', archived: true, query: 'rose' });
  expect(listed).toHaveBeenCalledTimes(1);
});

it('explains an empty library', async () => {
  listed.mockResolvedValue({ data: [], nextCursor: null });
  open();
  expect(await screen.findByText('No artifacts yet')).toBeInTheDocument();
});

it('can try again when the list does not load', async () => {
  listed.mockRejectedValueOnce(refusal(500));
  open();
  expect(await screen.findByText("Couldn't load your artifacts")).toBeInTheDocument();
  expect(screen.queryByText('No artifacts yet')).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByRole('link', { name: 'Garden' })).toBeInTheDocument();
});

it('repeats only the page that did not load, and shows an artifact that moved once', async () => {
  listed.mockImplementation(async ({ cursor } = {}) =>
    cursor
      ? { data: [entry('Garden'), entry('Roof')], nextCursor: null }
      : { data: [entry('Garden'), entry('Plan')], nextCursor: 'next' },
  );
  listed.mockResolvedValueOnce({ data: [entry('Garden'), entry('Plan')], nextCursor: 'next' });
  listed.mockRejectedValueOnce(refusal(500));
  open();
  expect(await screen.findByText("Couldn't load your artifacts")).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Plan' })).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByRole('link', { name: 'Roof' })).toBeInTheDocument();
  expect(screen.getAllByRole('link')).toHaveLength(3);
  expect(listed.mock.calls.map(([params]) => params?.cursor)).toEqual([undefined, 'next', 'next']);
});

it('offers only what the person may do', async () => {
  const data = [
    entry('Seen', { permissions: VIEW }),
    entry('Edited', { permissions: VIEW | EDIT }),
    entry('Managed', { permissions: VIEW, managed: true }),
  ];
  listed.mockResolvedValue({ data, nextCursor: null });
  open('/workspace/artifacts?tab=shared');
  const names = async (title: string) => {
    await userEvent.click(await screen.findByRole('button', { name: `Options for ${title}` }));
    const found = (await screen.findAllByRole('menuitem')).map(({ textContent }) => textContent);
    await userEvent.keyboard('{Escape}');
    /** A closing menu stays until its animation ends; the next one must not be read with it. */
    await waitFor(() => expect(screen.queryAllByRole('menuitem')).toHaveLength(0));
    return found;
  };
  expect(await names('Seen')).toEqual(['Copy link']);
  expect(await names('Edited')).toEqual(['Copy link', 'Edit details']);
  expect(await names('Managed')).toEqual(['Copy link', 'Archive', 'Delete']);
});

it('lets a manager withdraw a public link they may not see, where links are offered', async () => {
  const data = [entry('Owned'), entry('Managed', { permissions: VIEW, managed: true })];
  listed.mockResolvedValue({ data, nextCursor: null });
  unlinked.mockResolvedValue({ withdrawn: true });
  const offered = (
    <PublicLinksContext.Provider value={true}>
      <Library />
    </PublicLinksContext.Provider>
  );
  open('/workspace/artifacts?tab=shared', offered);
  await userEvent.click(await screen.findByRole('button', { name: 'Options for Owned' }));
  /** Whoever may share it has the link in the share dialog. */
  expect(screen.queryByRole('menuitem', { name: 'Withdraw link' })).not.toBeInTheDocument();
  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryAllByRole('menuitem')).toHaveLength(0));
  await choose('Managed', 'Withdraw link');
  const asked = await screen.findByRole('alertdialog', {
    name: 'Withdraw the public link of Managed?',
  });
  expect(unlinked).not.toHaveBeenCalled();
  await userEvent.click(within(asked).getByRole('button', { name: 'Withdraw' }));
  await waitFor(() => expect(unlinked).toHaveBeenCalledWith('Managed'));
  expect(mockToast).toHaveBeenCalledWith({
    status: 'success',
    message: 'The public link of Managed was withdrawn.',
  });
  expect(screen.queryByText(/share\/artifact/)).not.toBeInTheDocument();
});

describe('copies', () => {
  const version = {
    number: 1,
    files: [],
    fileCount: 1,
    totalSize: 9,
    entry: 'index.html',
    createdBy: { user: 'me' },
    createdAt: '2026-12-01T09:00:00.000Z',
  };
  beforeEach(() => {
    mockMayCreate = true;
    const data = [entry('Plan', { permissions: VIEW }), entry('Managed', { permissions: 0 })];
    listed.mockResolvedValue({ data, nextCursor: null });
    copied.mockResolvedValue({ artifact: entry('new', { title: 'Copy of Plan' }), version });
  });

  it('makes one of the newest version for a person who may only view it, and opens it', async () => {
    open('/workspace/artifacts?tab=shared');
    expect(await screen.findByRole('link', { name: 'Managed' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Options for Managed' })).not.toBeInTheDocument();
    await choose('Plan', 'Make a copy');
    await waitFor(() => expect(address).toBe('/a/new'));
    expect(copied.mock.calls).toEqual([
      ['Plan', { version: 2, title: 'Copy of Plan', key: expect.any(String) }],
    ]);
    expect(mockToast).toHaveBeenCalledWith({
      status: 'success',
      message: 'Copy of Plan is now in your artifacts.',
    });
  });

  it('keeps the title when the longer one would not fit', async () => {
    const title = 'x'.repeat(195);
    listed.mockResolvedValue({ data: [entry(title)], nextCursor: null });
    open();
    await choose(title, 'Make a copy');
    await waitFor(() =>
      expect(copied).toHaveBeenCalledWith(title, expect.objectContaining({ title })),
    );
  });

  it('asks for the same copy again only when the server gave no answer', async () => {
    copied
      .mockRejectedValueOnce(new AxiosError('offline'))
      .mockRejectedValueOnce(refusal(403, { error: { code: 'artifact_limit' } }))
      .mockRejectedValueOnce(refusal(500, { error: { code: 'server_error' } }))
      .mockRejectedValueOnce(refusal(400, { error: 'content_filter_block' }))
      .mockRejectedValueOnce(refusal(404, { error: { code: 'not_found' } }))
      .mockRejectedValueOnce(refusal(404, { error: { code: 'version_not_found' } }));
    open();
    const messages = [
      'The copy could not be made. Try again.',
      'You have as many artifacts as you may have. Delete one to make room.',
      'The copy could not be made. Try again.',
      "This deployment's content rules do not allow this copy.",
      'This artifact is not available',
      'This version is no longer kept',
    ];
    for (const [index, message] of messages.entries()) {
      await choose('Plan', 'Make a copy');
      await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(index + 1));
      expect(mockToast).toHaveBeenLastCalledWith({ status: 'error', message });
      await waitFor(() => expect(screen.queryAllByRole('menuitem')).toHaveLength(0));
    }
    expect(address).toBe('/workspace/artifacts');
    const [offline, full, failed] = copied.mock.calls.map(([, payload]) => payload.key);
    expect(full).toBe(offline);
    expect(failed).not.toBe(full);
  });

  it('is not offered to a role that may not create', async () => {
    mockMayCreate = false;
    open();
    await userEvent.click(await screen.findByRole('button', { name: 'Options for Plan' }));
    expect(await screen.findByRole('menuitem', { name: 'Copy link' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Make a copy' })).not.toBeInTheDocument();
  });

  it('says in the details what it was copied from, as long as that can be seen', async () => {
    const own = entry('Garden');
    listed.mockResolvedValue({ data: [own], nextCursor: null });
    loaded.mockResolvedValueOnce({
      artifact: own,
      version,
      source: { artifactId: 'first', title: 'Meadow' },
    });
    open();
    await choose('Garden', 'Edit details');
    const dialog = await screen.findByRole('dialog');
    const link = await within(dialog).findByRole('link', { name: 'Copied from Meadow' });
    expect(link).toHaveAttribute('href', '/a/first');
    await userEvent.keyboard('{Escape}');
    await choose('Garden', 'Edit details');
    await waitFor(() => expect(loaded).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(/Copied from/)).not.toBeInTheDocument();
  });
});

it('does not offer sharing to a role that cannot share', async () => {
  mockCanShare = false;
  open();
  await userEvent.click(await screen.findByRole('button', { name: 'Options for Garden' }));
  expect(await screen.findByRole('menuitem', { name: 'Edit details' })).toBeInTheDocument();
  expect(screen.queryByRole('menuitem', { name: 'Share' })).not.toBeInTheDocument();
});

it('copies the link and opens the share dialog', async () => {
  open();
  await choose('Garden', 'Copy link');
  expect(mockCopy).toHaveBeenCalledWith(expect.stringMatching(/^http.+\/a\/Garden$/));
  await choose('Garden', 'Share');
  expect(await screen.findByText('Share db-Garden')).toBeInTheDocument();
  /** Who sees it, and what the person may do with it, come with the list. */
  const loads = listed.mock.calls.length;
  await userEvent.click(screen.getByRole('button', { name: 'Save sharing' }));
  await waitFor(() => expect(listed.mock.calls.length).toBeGreaterThan(loads));
});

it('saves a new title for the revision it was read at', async () => {
  updated.mockResolvedValue(entry('Garden', { title: 'Roses', revision: 5 }));
  open();
  await choose('Garden', 'Edit details');
  const dialog = await screen.findByRole('dialog');
  const title = within(dialog).getByRole('textbox', { name: 'Title' });
  await userEvent.clear(title);
  expect(within(dialog).getByRole('button', { name: 'Save' })).toBeDisabled();
  listed.mockResolvedValue({ data: [entry('Garden', { title: 'Roses' })], nextCursor: null });
  await userEvent.type(title, ' Roses {Enter}');
  expect(await screen.findByRole('link', { name: 'Roses' })).toBeInTheDocument();
  expect(updated).toHaveBeenCalledWith('Garden', {
    title: 'Roses',
    description: '',
    expectedRevision: 4,
  });
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
});

it('keeps the dialog and the focus when the order of the list changes meanwhile', async () => {
  const pair = [entry('Plan'), entry('Garden')];
  listed.mockResolvedValue({ data: pair, nextCursor: null });
  updated.mockResolvedValue(entry('Garden', { title: 'Roses', revision: 5 }));
  const client = open();
  await choose('Garden', 'Edit details');
  const title = within(await screen.findByRole('dialog')).getByRole('textbox', { name: 'Title' });
  await userEvent.clear(title);
  await userEvent.type(title, 'Roses');
  listed.mockResolvedValue({ data: [...pair].reverse(), nextCursor: null });
  await act(async () => void client.invalidateQueries());
  expect(title).toBeInTheDocument();
  expect(title).toHaveValue('Roses');
  listed.mockResolvedValue({
    data: [entry('Garden', { title: 'Roses' }), entry('Plan')],
    nextCursor: null,
  });
  await userEvent.type(title, '{Enter}');
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Options for Roses' })).toHaveFocus(),
  );
});

it('says so when someone else changed the details, and keeps what was typed', async () => {
  const current = entry('Garden', { title: 'Tulips', revision: 9 });
  updated.mockRejectedValueOnce(
    refusal(409, {
      error: {
        code: 'revision_conflict',
        message: '',
        current: { artifact: current, version: null },
      },
    }),
  );
  updated.mockResolvedValueOnce(current);
  open();
  await choose('Garden', 'Edit details');
  const dialog = await screen.findByRole('dialog');
  await userEvent.type(within(dialog).getByRole('textbox', { name: 'Title' }), ' plan');
  await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
  expect(await within(dialog).findByRole('alert')).toHaveTextContent('Tulips');
  expect(within(dialog).getByRole('textbox', { name: 'Title' })).toHaveValue('Garden plan');
  await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(updated.mock.lastCall?.[1].expectedRevision).toBe(9);
});

it('archives without asking and brings back from the archive', async () => {
  archived.mockResolvedValue(entry('Garden'));
  open();
  await choose('Garden', 'Archive');
  await waitFor(() => expect(archived).toHaveBeenLastCalledWith('Garden', true));
  await waitFor(() => expect(listed).toHaveBeenCalledTimes(2));
  const gone = entry('Garden', { archivedAt: '2026-12-02T09:00:00.000Z' });
  listed.mockResolvedValue({ data: [gone], nextCursor: null });
  await userEvent.click(screen.getByRole('tab', { name: 'Archived' }));
  await choose('Garden', 'Unarchive');
  await waitFor(() => expect(archived).toHaveBeenLastCalledWith('Garden', false));
});

describe('bringing back an artifact whose public link then works again', () => {
  const archivedAt = '2026-12-02T09:00:00.000Z';
  const openArchive = (more: Partial<TArtifactEntry>, isOffered = true) => {
    listed.mockResolvedValue({
      data: [entry('Garden', { archivedAt, ...more })],
      nextCursor: null,
    });
    open(
      '/workspace/artifacts?tab=archived',
      <PublicLinksContext.Provider value={isOffered}>
        <Library />
      </PublicLinksContext.Provider>,
    );
  };
  const question = () =>
    screen.findByRole('alertdialog', { name: 'Take Garden out of the archive?' });

  it.each([
    ['another tab made a link', true],
    ['only the publisher can make public links', false],
  ])('checks again when %s', async (_case, offered) => {
    exposure.mockResolvedValue({ waiting: 'yes' });
    openArchive({}, offered);
    await choose('Garden', 'Unarchive');
    expect(await question()).toBeVisible();
    expect(archived).not.toHaveBeenCalled();
  });

  it('ignores a late answer after closing the menu', async () => {
    let finish!: () => void;
    exposure.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve({ waiting: 'no' });
      }),
    );
    openArchive({});
    await choose('Garden', 'Unarchive');
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    await act(async () => finish());
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(archived).not.toHaveBeenCalled();
  });

  it('asks when the current audience cannot be read', async () => {
    exposure.mockRejectedValueOnce(refusal(500));
    openArchive({});
    await choose('Garden', 'Unarchive');
    expect(await question()).toHaveAccessibleDescription(/^If this artifact was shared/);
    expect(archived).not.toHaveBeenCalled();
  });

  it('says so first, and brings it back only after that', async () => {
    archived.mockRejectedValueOnce(refusal(500));
    archived.mockResolvedValueOnce(entry('Garden'));
    exposure.mockResolvedValue({ waiting: 'yes' });
    openArchive({ isLinked: true });
    await choose('Garden', 'Unarchive');
    const asking = await question();
    expect(asking).toHaveAccessibleDescription(/public link or a shared chat/);
    expect(archived).not.toHaveBeenCalled();
    await userEvent.click(within(asking).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(archived).not.toHaveBeenCalled();

    await choose('Garden', 'Unarchive');
    const again = within(await question()).getByRole('button', { name: 'Unarchive' });
    await userEvent.click(again);
    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1));
    expect(mockToast.mock.lastCall?.[0]).toMatchObject({ status: 'error' });
    await waitFor(() => expect(again).toBeEnabled());
    await userEvent.click(again);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(archived).toHaveBeenLastCalledWith('Garden', false);
  });

  it('does not archive it again when someone else has brought it back meanwhile', async () => {
    archived.mockResolvedValue(entry('Garden'));
    open(
      '/workspace/artifacts',
      <Unarchive isLinked artifact={entry('Garden')} onClose={jest.fn()} />,
    );
    await userEvent.click(within(await question()).getByRole('button', { name: 'Unarchive' }));
    await waitFor(() => expect(archived).toHaveBeenCalledWith('Garden', false));
  });

  it('tells a manager who may not share it only that there may be one', async () => {
    exposure.mockResolvedValue({ waiting: 'maybe' });
    openArchive({ permissions: VIEW, managed: true });
    await choose('Garden', 'Unarchive');
    expect(await question()).toHaveAccessibleDescription(/^If this artifact was shared/);
  });

  it.each([
    ['there is no link', {}, true],
    ['links are not offered', { isLinked: true as const }, false],
  ])('asks nothing where %s', async (_case, more, isOffered) => {
    archived.mockResolvedValue(entry('Garden'));
    openArchive(more, isOffered);
    await choose('Garden', 'Unarchive');
    await waitFor(() => expect(archived).toHaveBeenCalledWith('Garden', false));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });
});

it('deletes only after asking, and stays with the person when that fails', async () => {
  deleted.mockRejectedValueOnce(refusal(500));
  deleted.mockResolvedValueOnce(undefined);
  open();
  await choose('Garden', 'Delete');
  const dialog = await screen.findByRole('alertdialog', { name: 'Delete Garden?' });
  expect(deleted).not.toHaveBeenCalled();
  await userEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
  await waitFor(() =>
    expect(mockToast).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'error' })),
  );
  expect(dialog).toBeInTheDocument();
  listed.mockResolvedValue({ data: [], nextCursor: null });
  await userEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
  expect(await screen.findByText('No artifacts yet')).toBeInTheDocument();
  expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  await waitFor(() => expect(document.body).not.toHaveFocus());
});

it('sends a person without access to a new chat, and asks for nothing', async () => {
  mockAccess = { loaded: false, canUse: false, publicLinks: false };
  open(undefined, <Gate />);
  expect(address).toBe('/workspace/artifacts');
  cleanup();
  mockAccess = { loaded: true, canUse: false, publicLinks: false };
  await act(async () => void open(undefined, <Gate />));
  expect(address).toBe('/c/new');
  expect(listed).not.toHaveBeenCalled();
});
