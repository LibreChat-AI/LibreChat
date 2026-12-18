import { AxiosError, AxiosHeaders } from 'axios';
import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import { PermissionBits, dataService } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TArtifactAddress, TArtifactVersionRef } from 'librechat-data-provider';
import type { AxiosResponse } from 'axios';
import type { FrameProps } from '../Frame';
import Page from '../Page';

/** Only the requests are replaced; the module's exports cannot be spied on. */
jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  const replaced = { getArtifact: jest.fn(), getArtifactAddress: jest.fn() };
  return { ...actual, dataService: { ...actual.dataService, ...replaced } };
});
/** The address is loaded by a frame, which `Viewer.test.tsx` covers. */
jest.mock('../Frame', () => ({
  __esModule: true,
  default: ({ url }: FrameProps) => <div data-testid="frame">{url}</div>,
}));
jest.mock('~/components/Sharing', () => ({ GenericGrantAccessDialog: () => null }));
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

const view = jest.mocked(dataService.getArtifactAddress);
const onAsk = jest.fn();
const onShow = jest.fn();
let permissions: number;

const answer = (number: number): TArtifactAddress => ({
  artifact: {
    permissions,
    _id: 'db-id',
    kind: 'html',
    revision: 1,
    author: 'someone',
    artifactId: 'one',
    title: 'Garden report',
    currentVersion: 3,
    createdAt: '2026-12-01T09:00:00.000Z',
    updatedAt: '2026-12-01T09:00:00.000Z',
  },
  version: {
    number,
    files: [],
    fileCount: 1,
    totalSize: 10,
    entry: 'index.html',
    createdBy: { user: 'someone' },
    createdAt: '2026-12-01T09:00:00.000Z',
  },
  url: `https://view.example/${number}`,
  expiresAt: '2026-12-01T11:00:00.000Z',
});

function refusal(status: number, data: object): AxiosError {
  const config = { headers: new AxiosHeaders() };
  const response: AxiosResponse = { status, data, config, headers: {}, statusText: '' };
  return new AxiosError('failed', undefined, config, undefined, response);
}

const open = (version: TArtifactVersionRef = 'live') =>
  render(
    <QueryClientProvider
      client={new QueryClient({ logger: { log: () => {}, warn: () => {}, error: () => {} } })}
    >
      <Page artifactId="one" version={version} userName="Ana" onShow={onShow} onAsk={onAsk} />
    </QueryClientProvider>,
  );
const press = (name: string) => userEvent.click(screen.getByRole('button', { name }));

beforeEach(() => {
  jest.clearAllMocks();
  document.title = 'LibreChat';
  permissions = PermissionBits.VIEW | PermissionBits.EDIT;
  view.mockImplementation(async (_id, number) => answer(number === 'live' ? 3 : number));
});

it('shows the newest version with one request, as a page of its own', async () => {
  open();
  expect(await screen.findByText('https://view.example/3')).toBeInTheDocument();
  expect(view.mock.calls).toEqual([['one', 'live']]);
  expect(dataService.getArtifact).not.toHaveBeenCalled();
  expect(screen.getByRole('main', { name: 'Garden report' })).toBeInTheDocument();
  expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Garden report');
  expect(document.title).toBe('Garden report');
  expect(screen.getByRole('button', { name: 'Version 3' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Close artifact' })).not.toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'Open in a new tab' })).not.toBeInTheDocument();
});

it('shows an older version, and the way to the newest', async () => {
  open(2);
  expect(await screen.findByText('https://view.example/2')).toBeInTheDocument();
  await press('Show the newest version');
  expect(onShow).toHaveBeenCalledWith(3, false);
});

it.each([
  ['the newest version, whichever that will be', 'live', '/a/one'],
  ['the version shown, if it is an older one', 2, '/a/one?v=2'],
] as const)('copies a link to %s', async (_case, version, path) => {
  open(version);
  await screen.findByTestId('frame');
  await press('Copy link');
  expect(mockCopy).toHaveBeenCalledWith(`${window.location.origin}${path}`);
  expect(mockToast).toHaveBeenCalledWith({
    status: 'success',
    message: 'Link copied. Only people this artifact is shared with can open it.',
  });
});

it('begins a request for a change that names the artifact to a new chat', async () => {
  open();
  await screen.findByTestId('frame');
  await press('Ask for a change');
  expect(onAsk).toHaveBeenCalledWith('Change the artifact "Garden report" (one) as follows: ');
});

it('offers no change to someone who can only look', async () => {
  permissions = PermissionBits.VIEW;
  open();
  await screen.findByTestId('frame');
  expect(screen.queryByRole('button', { name: 'Ask for a change' })).not.toBeInTheDocument();
});

it.each([
  ['missing, deleted or not shared', refusal(404, { error: { code: 'not_found' } })],
  ['not theirs to read', refusal(403, { error: { code: 'forbidden' } })],
  ['kept from their role', refusal(403, { message: 'Forbidden: Insufficient permissions' })],
])('says the same of an artifact that is %s', async (_case, error) => {
  view.mockRejectedValue(error);
  open();
  expect(
    await screen.findByText(
      'This artifact does not exist, or it has not been shared with you. You are signed in as Ana.',
    ),
  ).toBeInTheDocument();
  expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Artifact');
  expect(document.title).toBe('Artifact');
  expect(screen.queryByRole('button', { name: 'Copy link' })).not.toBeInTheDocument();
  expect(view).toHaveBeenCalledTimes(1);
});
