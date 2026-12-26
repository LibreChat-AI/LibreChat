import React from 'react';
import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { AxiosError, AxiosHeaders } from 'axios';
import userEvent from '@testing-library/user-event';
import { ContentParts } from '@librechat/chat/components';
import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ContentTypes, dataService, includeArtifactResult } from 'librechat-data-provider';
import type { StoredContentPart } from 'librechat-data-provider';
import type { FrameProps } from '../../Frame';
import { ChatSurfaceHarness } from 'test/harness';
import '~/Providers/MessagePartsHostContext';
import Reader from '../Reader';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  const replaced = { getSharedArtifact: jest.fn(), reportArtifact: jest.fn() };
  return { ...actual, dataService: { ...actual.dataService, ...replaced } };
});
let mockFrame: FrameProps | undefined;
jest.mock('../../Frame', () => ({
  __esModule: true,
  default: function MockFrame(props: FrameProps) {
    mockFrame = props;
    return <div data-testid="frame">{props.url}</div>;
  },
}));

const open = jest.mocked(dataService.getSharedArtifact);
const report = jest.mocked(dataService.reportArtifact);

const failure = (status: number): AxiosError => {
  const config = { headers: new AxiosHeaders() };
  const response = { status, statusText: '', headers: {}, config, data: {} };
  return new AxiosError('failed', String(status), config, undefined, response);
};

const answer = (url = 'https://artifacts.example/exhibit/token-1/view') => ({
  title: 'Garden plan',
  kind: 'html' as const,
  url,
  expiresAt: '2026-12-20T14:00:00.000Z',
});

const part: StoredContentPart = {
  type: ContentTypes.TOOL_CALL,
  tool_call: {
    id: 'call',
    name: 'create_artifact',
    args: '{}',
    type: 'tool_call',
    progress: 1,
    output: includeArtifactResult({
      artifactId: 'artifact_a',
      version: 2,
      kind: 'html',
      title: 'Garden plan',
    }),
  },
};

const draw = () =>
  render(
    <MemoryRouter>
      <QueryClientProvider client={new QueryClient()}>
        <RecoilRoot>
          <ChatSurfaceHarness>
            <Reader shareId="share_1" app="Acme Chat">
              <ContentParts
                messageId="reply"
                content={[part]}
                isCreatedByUser={false}
                showThinking={false}
                isSubmitting={false}
                isLatestMessage
                isLast
              />
            </Reader>
          </ChatSurfaceHarness>
        </RecoilRoot>
      </QueryClientProvider>
    </MemoryRouter>,
  );

const row = () => screen.getByRole('button', { name: /Garden plan.*Version 2/ });

beforeEach(() => {
  jest.clearAllMocks();
  mockFrame = undefined;
  open.mockResolvedValue(answer());
});

it('opens an artifact of a shared chat in a window, and gives the focus back to its row', async () => {
  draw();
  expect(open).not.toHaveBeenCalled();
  await userEvent.click(row());

  const dialog = await screen.findByRole('dialog', { name: 'Garden plan' });
  expect(dialog).toHaveAccessibleDescription(
    'Made by a user of Acme Chat. Not checked by Acme Chat.',
  );
  expect(await screen.findByTestId('frame')).toHaveTextContent('token-1');
  expect(open).toHaveBeenCalledWith('share_1', 'artifact_a', 2);

  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(row()).toHaveFocus();
  expect(row()).toHaveAttribute('aria-expanded', 'false');
});

it('asks again each time it is opened, because the chat may have stopped sharing it', async () => {
  draw();
  await userEvent.click(row());
  await screen.findByTestId('frame');
  await userEvent.keyboard('{Escape}');
  open.mockRejectedValue(failure(404));
  await userEvent.click(row());
  expect(await screen.findByText('No longer available')).toBeInTheDocument();
  expect(screen.queryByTestId('frame')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
});

it('offers another try when the server could not answer', async () => {
  open.mockRejectedValueOnce(failure(500));
  draw();
  await userEvent.click(row());
  await userEvent.click(await screen.findByRole('button', { name: 'Retry' }));
  expect(await screen.findByTestId('frame')).toBeInTheDocument();
  expect(open).toHaveBeenCalledTimes(2);
});

it('gets a new address when the old one ends, and sends nothing back', async () => {
  draw();
  await userEvent.click(row());
  await screen.findByTestId('frame');
  open.mockResolvedValue(answer('https://artifacts.example/exhibit/token-2/view'));
  await act(async () => {
    expect(await mockFrame?.onRenew()).toContain('token-2');
  });
  await waitFor(() => expect(screen.getByTestId('frame')).toHaveTextContent('token-2'));
  mockFrame?.onFindings({ status: 'ok', errors: [], failedRequests: [], violations: [] }, 'one');
  expect(report).not.toHaveBeenCalled();
});

it('takes an open artifact off the screen when the chat stops sharing it', async () => {
  draw();
  await userEvent.click(row());
  await screen.findByTestId('frame');
  act(() => mockFrame?.follow?.onGone());
  expect(screen.queryByTestId('frame')).not.toBeInTheDocument();
  expect(screen.getByRole('status')).toHaveTextContent('No longer available');
});
