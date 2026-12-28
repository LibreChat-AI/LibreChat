import type { RunHandoverRequest } from './handover';
import type { ChatTurnFacts } from '../chat/origin';
import { captureChatTurnOrigin } from '../chat/origin';
import { createEventRowReader } from './answer';

const event = {
  id: 'event-1',
  type: 'github.pull_request.review_submitted',
  occurredAt: 1234,
  source: { type: 'subscription', id: 'subscription-1' },
};
const row = { subscription: 'subscription-1', key: 'delivery-1', occurredAt: 1234 };
const user = { id: 'user-1' };
const paused = {
  createdAt: 1,
  metadata: {
    userId: 'user-1',
    agent_id: 'agent-1',
    trigger: {
      subject: { kind: 'subscription', id: 'subscription-1' },
      delivery: { key: 'delivery-1', event },
    },
  },
};
const getJob = jest.fn();
const read = createEventRowReader({ getJob });

function request(body: object, { triggered, path = '/' }: { triggered: boolean; path?: string }) {
  const req = { body, path, user, headers: {} } as unknown as RunHandoverRequest;
  captureChatTurnOrigin(req, { triggered, body } satisfies ChatTurnFacts);
  return req;
}

beforeEach(() => getJob.mockReset().mockResolvedValue(paused));

describe('the event run a chat turn belongs to', () => {
  const delivered = { agent_id: 'agent-1', clientRequestId: 'delivery-1', agentTrigger: { event } };

  it('is the one its delivery starts, without reading a job', async () => {
    await expect(read(request(delivered, { triggered: true }))).resolves.toEqual(row);
    expect(getJob).not.toHaveBeenCalled();
  });

  it('is none for a person who sends the same fields', async () => {
    await expect(read(request(delivered, { triggered: false }))).resolves.toBeUndefined();
    expect(getJob).not.toHaveBeenCalled();
  });

  it('is the one of the paused job that a person resumes', async () => {
    const req = request({ conversationId: 'chat-1' }, { triggered: false, path: '/resume' });
    await expect(read(req)).resolves.toEqual(row);
    expect(getJob).toHaveBeenCalledTimes(1);
  });

  it("is none for another person's job, or one that is gone", async () => {
    const resume = () =>
      request({ conversationId: 'chat-1' }, { triggered: false, path: '/resume' });
    getJob.mockResolvedValue({ ...paused, metadata: { ...paused.metadata, userId: 'user-2' } });
    await expect(read(resume())).resolves.toBeUndefined();
    getJob.mockResolvedValue(null);
    await expect(read(resume())).resolves.toBeUndefined();
  });
});
