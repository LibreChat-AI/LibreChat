import type { ChatTransport, TFixedSchedulePause } from 'librechat-data-provider';
import { postGenerationRequest } from '../../../../data-provider/SSE/protocol';
import { followFixedPause } from '../stream';

const mockReconnect = jest.fn<void, Parameters<ChatTransport['reconnectToStream']>>();

jest.mock('../../../../data-provider/SSE/protocol', () => ({ postGenerationRequest: jest.fn() }));
jest.mock('@librechat/chat', () => ({
  ...jest.requireActual('@librechat/chat'),
  createSSETransport: () => ({ reconnectToStream: mockReconnect }),
}));

const pause: TFixedSchedulePause = {
  conversationId: 'conversation',
  scheduledFor: '2026-12-01T00:00:00.000Z',
  agentId: 'agent',
  generationCreatedAt: 1,
  actionId: 'action',
  expiresAt: Date.now() + 600_000,
  payload: { type: 'ask_user_question', question: { question: 'Question' } },
  approvalRef: 'approval',
  streamRef: 'stream',
};
const post = jest.mocked(postGenerationRequest);
const refusal = (status: number, code: string) =>
  Object.assign(new Error('refused'), { response: { status, data: { code }, headers: {} } });

function answer() {
  const onEnd = jest.fn();
  const controller = new AbortController();
  const sent = followFixedPause({
    pause,
    resolution: 'Yes',
    token: 'token',
    controller,
    onText: jest.fn(),
    onEnd,
  }).then(
    () => undefined,
    (error: unknown) => error,
  );
  return { sent, onEnd };
}

beforeEach(() => {
  jest.useFakeTimers();
  post.mockReset();
  mockReconnect.mockImplementation((_request, { onEvent }) =>
    onEvent({
      type: 'sync',
      data: { resumeState: { conversationId: 'conversation' } },
    } as Parameters<typeof onEvent>[0]),
  );
});
afterEach(() => jest.useRealTimers());

it('sends an answer again while no agent can run, and once more only then', async () => {
  post.mockRejectedValueOnce(refusal(503, 'SERVER_NOT_READY')).mockResolvedValue(undefined);
  const { sent, onEnd } = answer();
  await jest.advanceTimersByTimeAsync(2_000);
  await expect(sent).resolves.toBeUndefined();
  expect(post).toHaveBeenCalledTimes(2);
  expect(onEnd).not.toHaveBeenCalled();
});

it('leaves the run waiting when no agent could run for two minutes', async () => {
  post.mockRejectedValue(refusal(503, 'SERVER_NOT_READY'));
  const { sent, onEnd } = answer();
  await jest.advanceTimersByTimeAsync(121_000);
  await expect(sent).resolves.toMatchObject({
    response: { status: 503, data: { code: 'SERVER_NOT_READY' } },
  });
  expect(onEnd).not.toHaveBeenCalled();
});

it('shows a run as interrupted when its answer may have been used', async () => {
  post.mockRejectedValue(refusal(502, 'agent_run_outcome_unknown'));
  const { sent, onEnd } = answer();
  await jest.advanceTimersByTimeAsync(0);
  await expect(sent).resolves.toMatchObject({ response: { status: 502 } });
  expect(post).toHaveBeenCalledTimes(1);
  expect(onEnd).toHaveBeenCalledWith('interrupted');
});
