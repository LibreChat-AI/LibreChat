import React from 'react';
import { AxiosError, AxiosHeaders } from 'axios';
import userEvent from '@testing-library/user-event';
import { dataService } from 'librechat-data-provider';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TArtifactFindings } from 'librechat-data-provider';
import type { FrameProps } from '../../Frame';
import Page from '../Page';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  const replaced = {
    getPublicArtifact: jest.fn(),
    reportArtifact: jest.fn(),
    checkPublicArtifact: jest.fn(),
  };
  return { ...actual, dataService: { ...actual.dataService, ...replaced } };
});
let mockFrame: FrameProps | undefined;
let mockLayer: HTMLElement | undefined;
jest.mock('../../Frame', () => ({
  __esModule: true,
  default: function MockFrame(props: FrameProps) {
    const { usePortalContainer } = jest.requireActual('@librechat/client');
    mockFrame = props;
    mockLayer = usePortalContainer();
    return <div data-testid="frame">{props.url}</div>;
  },
}));
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { appTitle: 'Acme Chat' } }),
}));

const open = jest.mocked(dataService.getPublicArtifact);
const report = jest.mocked(dataService.reportArtifact);
const LINK_ID = 'Abc_def-0123456789abcdefGHIJKLMN';

const failure = (status: number): AxiosError => {
  const config = { headers: new AxiosHeaders() };
  const response = { status, statusText: '', headers: {}, config, data: {} };
  return new AxiosError('failed', String(status), config, undefined, response);
};

const answer = (url = 'https://artifacts.example/exhibit/token-1/view') => ({
  title: 'Garden plan',
  kind: 'html' as const,
  url,
  expiresAt: '2026-12-17T14:00:00.000Z',
});

function visit() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={[`/share/artifact/${LINK_ID}`]}>
        <Routes>
          <Route path="/share/artifact/:linkId" element={<Page />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const meta = (name: string) => document.head.querySelector(`meta[name="${name}"]`);

beforeEach(() => {
  jest.clearAllMocks();
  mockFrame = undefined;
  mockLayer = undefined;
  open.mockResolvedValue(answer());
});

it('shows the artifact under a bar that says who made it and that nobody checked it', async () => {
  const { unmount } = visit();
  expect(await screen.findByRole('heading', { name: 'Garden plan' })).toBeInTheDocument();
  expect(open).toHaveBeenCalledWith(LINK_ID);
  expect(
    screen.getByText('Made by a user of Acme Chat. Not checked by Acme Chat.'),
  ).toBeInTheDocument();
  expect(screen.getByTestId('frame')).toHaveTextContent('token-1');
  expect(screen.queryByRole('button', { name: /sign in|log in/i })).not.toBeInTheDocument();
  expect(meta('robots')).toHaveAttribute('content', 'noindex, nofollow');
  expect(meta('referrer')).toHaveAttribute('content', 'no-referrer');
  expect(document.title).toBe('Shared artifact');
  unmount();
  expect(meta('robots')).toBeNull();
  expect(meta('referrer')).toBeNull();
});

it('opens the questions of the artifact inside the part that goes full screen', async () => {
  visit();
  const frame = await screen.findByTestId('frame');
  await waitFor(() => expect(mockLayer).toBeInstanceOf(HTMLElement));
  const box = frame.parentElement;
  expect(box?.contains(mockLayer ?? null)).toBe(true);
  expect(mockLayer).not.toBe(document.body);
});

it('sends nothing back about what the page found', async () => {
  visit();
  await screen.findByTestId('frame');
  const findings: TArtifactFindings = {
    status: 'errors',
    errors: [],
    failedRequests: [],
    violations: [],
  };
  act(() => mockFrame?.onFindings(findings, 'display'));
  expect(report).not.toHaveBeenCalled();
});

it('asks for a new address when the old one ends', async () => {
  visit();
  await screen.findByTestId('frame');
  open.mockResolvedValue(answer('https://artifacts.example/exhibit/token-2/view'));
  let renewed: string | undefined;
  await act(async () => {
    renewed = await mockFrame?.onRenew();
  });
  expect(renewed).toBe('https://artifacts.example/exhibit/token-2/view');
  expect(open).toHaveBeenCalledTimes(2);
});

it('says that the link does not work for 403 and 404 without revealing why', async () => {
  for (const status of [404, 403]) {
    open.mockRejectedValueOnce(failure(status));
    const { unmount } = visit();
    expect(
      await screen.findByRole('heading', { name: 'This link does not work any more.' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('frame')).not.toBeInTheDocument();
    unmount();
  }
});

it('offers to try again when the server failed', async () => {
  open.mockRejectedValueOnce(failure(500));
  visit();
  expect(
    await screen.findByRole('heading', { name: "Couldn't load this artifact" }),
  ).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(screen.getByTestId('frame')).toBeInTheDocument());
});

it('takes the artifact off the open page when its link ends, and says so', async () => {
  visit();
  await screen.findByTestId('frame');
  const seen = { page: answer().url, places: [] };
  await mockFrame?.follow?.ask(seen);
  expect(dataService.checkPublicArtifact).toHaveBeenCalledWith(LINK_ID, seen);
  act(() => mockFrame?.follow?.onGone());
  expect(screen.queryByTestId('frame')).not.toBeInTheDocument();
  expect(screen.getByRole('alert')).toHaveTextContent('This link does not work any more.');
  expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
});

it('keeps the open page when what the link shows now cannot be loaded', async () => {
  visit();
  await screen.findByTestId('frame');
  open.mockRejectedValueOnce(failure(404));
  act(() => mockFrame?.follow?.onReplaced());
  await waitFor(() => expect(open).toHaveBeenCalledTimes(2));
  expect(screen.getByTestId('frame')).toHaveTextContent('token-1');
  open.mockResolvedValue(answer('https://artifacts.example/exhibit/token-2/view'));
  act(() => mockFrame?.follow?.onReplaced());
  await waitFor(() => expect(screen.getByTestId('frame')).toHaveTextContent('token-2'));
});
