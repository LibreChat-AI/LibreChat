import { useState } from 'react';
import copy from 'copy-to-clipboard';
import userEvent from '@testing-library/user-event';
import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { PermissionBits, QueryKeys, dataService } from 'librechat-data-provider';
import type { TArtifact, TArtifactAddress, TArtifactVersion } from 'librechat-data-provider';
import { COLORED_LENGTH, SHOWN_SIZE } from '../Code';
import Panel from '../Panel';

jest.mock('copy-to-clipboard', () => ({ __esModule: true, default: jest.fn() }));
/** Only the requests are replaced; the module's exports cannot be spied on. */
jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  const replaced = {
    getArtifact: jest.fn(),
    getArtifactFile: jest.fn(),
    getArtifactAddress: jest.fn(),
  };
  return { ...actual, dataService: { ...actual.dataService, ...replaced } };
});
const mockSave = jest.fn();
jest.mock('~/utils/downloadFile', () => ({
  triggerDownload: (target: string, name: string) => mockSave(target, name),
}));
const mockToast = jest.fn();
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockToast }),
}));
const mockMounted = jest.fn();
jest.mock('../Frame', () => {
  const { useEffect } = jest.requireActual('react');
  function Frame() {
    useEffect(() => mockMounted(), []);
    return <div data-testid="frame" />;
  }
  return { __esModule: true, default: Frame };
});
jest.mock('~/components/Sharing', () => ({ GenericGrantAccessDialog: () => null }));

const get = jest.mocked(dataService.getArtifact);
const read = jest.mocked(dataService.getArtifactFile);
const view = jest.mocked(dataService.getArtifactAddress);

const artifact: TArtifact = {
  _id: 'db-id',
  kind: 'html',
  revision: 1,
  author: 'someone',
  artifactId: 'one',
  title: 'Garden report',
  currentVersion: 2,
  permissions: PermissionBits.VIEW,
  createdAt: '2026-12-01T09:00:00.000Z',
  updatedAt: '2026-12-01T09:00:00.000Z',
};
const version = (number: number, files: Record<string, number>): TArtifactVersion => ({
  number,
  totalSize: 10,
  entry: 'index.html',
  fileCount: Object.keys(files).length,
  createdBy: { user: 'someone' },
  createdAt: '2026-12-01T09:00:00.000Z',
  files: Object.entries(files).map(([path, size]) => ({ path, size, sha256: path })),
});
const address = (shown: TArtifactVersion): TArtifactAddress => ({
  artifact,
  version: shown,
  url: 'https://artifacts.example.com/exhibit/one/view',
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
});

let client: QueryClient;
let show: (number: number) => void;

function Host() {
  const [shown, setShown] = useState(2);
  show = setShown;
  return (
    <Panel
      kind="html"
      artifactId="one"
      version={shown}
      title="Garden report"
      onShow={setShown}
      onClose={jest.fn()}
    />
  );
}

async function open(...versions: TArtifactVersion[]) {
  view.mockImplementation(async (_id, number) => {
    const found = versions.find((one) => one.number === number);
    return found ? address(found) : Promise.reject(new Error('no such version'));
  });
  render(
    <QueryClientProvider client={client}>
      <Host />
    </QueryClientProvider>,
  );
  await userEvent.click(await screen.findByRole('button', { name: 'Show code' }));
}

const content = (path: string) => screen.findByLabelText(`Content of ${path}`);
const bytes = (...parts: BlobPart[]): Blob => new Blob(parts);

beforeAll(() => {
  /** jsdom has files, but no way to read them as a promise. */
  Object.defineProperty(Blob.prototype, 'arrayBuffer', {
    configurable: true,
    value(this: Blob) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsArrayBuffer(this);
      });
    },
  });
});

beforeEach(() => {
  jest.clearAllMocks();
  [get, read, view].forEach((request) => request.mockReset());
  jest.spyOn(console, 'error').mockImplementation();
  client = new QueryClient();
});

afterEach(() => {
  client.clear();
  jest.mocked(console.error).mockRestore();
});

it('shows the entry as text, over the artifact that stays loaded', async () => {
  read.mockResolvedValue(bytes('<h1>Garden</h1><script>alert(1)</script>'));
  await open(version(2, { 'app.js': 4, 'index.html': 40 }));
  expect(await content('index.html')).toHaveTextContent('<h1>Garden</h1><script>alert(1)</script>');
  expect(read).toHaveBeenCalledWith('one', 2, 'index.html');
  expect(document.querySelector('h1, pre script')).toBeNull();

  expect(screen.getByTestId('frame').closest('.invisible')).not.toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'Preview' }));
  expect(screen.getByRole('button', { name: 'Show code' })).toHaveFocus();
  expect(screen.queryByLabelText('Content of index.html')).toBeNull();
  expect(screen.getByTestId('frame').closest('.invisible')).toBeNull();
  expect(mockMounted).toHaveBeenCalledTimes(1);
});

it('keeps the chosen file at another version, unless that has no such file', async () => {
  read.mockImplementation(async (_id, number, path) => bytes(`${path} of ${number}`));
  await open(
    version(1, { 'index.html': 9, 'app.js': 9 }),
    version(2, { 'index.html': 9, 'app.js': 9 }),
    version(3, { 'index.html': 9 }),
  );
  await userEvent.click(
    await screen.findByRole('button', { name: 'File index.html, choose another' }),
  );
  await userEvent.click(await screen.findByRole('menuitemradio', { name: 'app.js' }));
  await waitFor(async () => expect(await content('app.js')).toHaveTextContent('app.js of 2'));
  act(() => show(1));
  await waitFor(async () => expect(await content('app.js')).toHaveTextContent('app.js of 1'));
  act(() => show(3));
  expect(await content('index.html')).toHaveTextContent('index.html of 3');
  expect(screen.queryByRole('button', { name: /choose another/ })).toBeNull();
});

it('copies the file as it was stored', async () => {
  const text = '\n  <p>Garden</p>\n';
  read.mockResolvedValue(bytes(text));
  await open(version(2, { 'index.html': 17 }));
  await content('index.html');
  await userEvent.click(screen.getByRole('button', { name: 'Copy code' }));
  expect(copy).toHaveBeenCalledWith(text, { format: 'text/plain' });
});

it('downloads the file that is shown, also an empty one, and by keyboard', async () => {
  const create = jest.fn((_file: Blob) => 'blob:file');
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: create });
  read.mockImplementation(async (_id, _number, path) => bytes(path === 'app.js' ? '' : '<p>1</p>'));
  await open(version(2, { 'index.html': 8, 'app.js': 0 }));
  await content('index.html');
  screen.getByRole('button', { name: 'Download index.html' }).focus();
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(mockSave).toHaveBeenCalledWith('blob:file', 'index.html'));
  expect(create.mock.calls[0][0]).toMatchObject({ type: 'application/octet-stream', size: 8 });
  expect(await screen.findByRole('button', { name: 'Downloaded!' })).toHaveFocus();

  await userEvent.click(screen.getByRole('button', { name: /choose another/ }));
  await userEvent.click(await screen.findByRole('menuitemradio', { name: 'app.js' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Download app.js' }));
  await waitFor(() => expect(mockSave).toHaveBeenLastCalledWith('blob:file', 'app.js'));
});

it('says when the file that is shown could not be downloaded', async () => {
  get.mockResolvedValue({ artifact, version: null });
  read.mockResolvedValueOnce(bytes('text')).mockRejectedValue(new Error('offline'));
  await open(version(2, { 'index.html': 4 }));
  await content('index.html');
  await userEvent.click(screen.getByRole('button', { name: 'Download index.html' }));
  await waitFor(() =>
    expect(mockToast).toHaveBeenCalledWith({
      status: 'error',
      message: "Couldn't load this file",
    }),
  );
  expect(mockSave).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'Downloaded!' })).toBeNull();
});

it('says that a file is not text', async () => {
  read.mockResolvedValue(bytes(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff])));
  await open(version(2, { 'index.html': 5 }));
  expect(await screen.findByText(/not text/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Copy code' })).toBeNull();
  expect(screen.getAllByRole('button', { name: 'Download index.html' })).toHaveLength(1);
});

it('does not ask for a file that is too large to show', async () => {
  await open(version(2, { 'index.html': SHOWN_SIZE + 1 }));
  expect(await screen.findByText(/too large/)).toBeInTheDocument();
  expect(read).not.toHaveBeenCalled();
});

describe('a file that is not shown', () => {
  const large = version(2, { 'index.html': 9, 'data/big.html': SHOWN_SIZE + 1 });
  const choose = async () => {
    await userEvent.click(screen.getByRole('button', { name: /choose another/ }));
    await userEvent.click(await screen.findByRole('menuitemradio', { name: 'data/big.html' }));
    return screen.findByRole('button', { name: 'Download data/big.html' });
  };
  const create = jest.fn((_file: Blob) => 'blob:file');

  beforeEach(() => {
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: create });
  });

  it('can be saved, and is never a page of LibreChat', async () => {
    read.mockResolvedValue(new Blob(['<script>'], { type: 'text/html' }));
    await open(large);
    await userEvent.click(await choose());
    await waitFor(() => expect(mockSave).toHaveBeenCalledWith('blob:file', 'big.html'));
    expect(read).toHaveBeenLastCalledWith('one', 2, 'data/big.html');
    expect(create.mock.calls[0][0]).toMatchObject({ type: 'application/octet-stream', size: 8 });
  });

  it('says when it could not be saved, and asks whether the artifact is still there', async () => {
    get.mockResolvedValue({ artifact, version: null });
    read.mockResolvedValueOnce(bytes('text')).mockRejectedValue(new Error('offline'));
    await open(large);
    const save = await choose();
    await userEvent.click(save);
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith({
        status: 'error',
        message: "Couldn't load this file",
      }),
    );
    expect(get).toHaveBeenCalledWith('one');
    expect(save).toBeEnabled();
    expect(mockSave).not.toHaveBeenCalled();
  });
});

it('shows a long file without colors, and an empty one', async () => {
  read.mockImplementation(async (_id, _number, path) =>
    bytes(path === 'index.html' ? 'a'.repeat(COLORED_LENGTH + 1) : ''),
  );
  await open(version(2, { 'index.html': COLORED_LENGTH + 1, 'empty.css': 0 }));
  expect((await content('index.html')).querySelector('code')).toHaveClass('language-plaintext');
  await userEvent.click(screen.getByRole('button', { name: /choose another/ }));
  await userEvent.click(await screen.findByRole('menuitemradio', { name: 'empty.css' }));
  expect(await content('empty.css')).toHaveTextContent('');
});

it('tries again after a failure, and asks whether the artifact is still there', async () => {
  get.mockResolvedValue({ artifact, version: null });
  read.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(bytes('back again'));
  await open(version(2, { 'index.html': 5 }));
  await userEvent.click(await screen.findByRole('button', { name: 'Retry' }));
  expect(await content('index.html')).toHaveTextContent('back again');
  expect(get).toHaveBeenCalledWith('one');
  expect(client.getQueryData([QueryKeys.artifact, 'one'])).toMatchObject({ artifactId: 'one' });
});

it('says so when the access has ended', async () => {
  get.mockResolvedValue({ artifact: { ...artifact, permissions: 0 }, version: null });
  read.mockRejectedValue(new Error('gone'));
  await open(version(2, { 'index.html': 5 }));
  expect(await screen.findByText('This artifact is not available')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Show code' })).toBeNull();
  expect(screen.queryByText('index.html')).toBeNull();
});
