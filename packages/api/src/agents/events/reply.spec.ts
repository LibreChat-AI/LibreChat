import type { TriggerRunAnswering, TriggerRunRef } from '@librechat/data-schemas';
import type { Connection } from 'librechat-data-provider';
import type { Replying, Source } from './provider';
import type { ReplyDeps } from './reply';
import {
  EMPTY_REPLY,
  FAILED_REPLY,
  REPLY_MAX,
  answerText,
  bounded,
  createAnswerReader,
  deliverReply,
  replies,
  replyInstructions,
  replyTarget,
  stableUuid,
} from './reply';

const ref = {
  subject: { kind: 'subscription', id: 'sub_1' },
  delivery: { key: 'delivery-1', event: { occurredAt: 1 } },
} as unknown as TriggerRunRef;

const connection = {
  id: 'conn_1',
  provider: 'github',
  installation: '42',
  status: 'active',
} as unknown as Connection;

function setup(options: {
  claim?: { item: string; thread?: string };
  /** How the claimed run ended, as its row holds it. */
  status?: string;
  conversationId?: string;
  answer?: string;
  post?: Replying['post'];
  awaits?: boolean;
  source?: 'none';
}) {
  const answered: unknown[] = [];
  const posts: unknown[][] = [];
  const reply: Replying = {
    post:
      options.post ??
      (async (...args) => {
        posts.push(args);
        return { ok: true };
      }),
    ...(options.awaits != null && { awaits: () => options.awaits === true }),
  };
  const conversationId = options.conversationId ?? 'convo-1';
  const claimed: TriggerRunAnswering = {
    reply: options.claim ?? { item: 'github:pr:7#3' },
    ...(options.status != null && { status: options.status as never }),
    ...(conversationId !== '' && { conversationId }),
  };
  const deps: ReplyDeps = {
    runs: {
      answered: jest.fn(async (_ref, outcome) => {
        answered.push(outcome);
      }),
    },
    answer: jest.fn(async () => options.answer ?? 'The fix looks right.'),
    source: jest.fn(async () =>
      options.source === 'none' ? null : ({ admit: () => null, reply } as unknown as Source),
    ),
  };
  return { deps, claimed, answered, posts };
}

describe('the helpers a reply is made with', () => {
  it('names the same post the same way every time, and a different post differently', () => {
    const first = stableUuid('delivery-1', 'linear:response');
    expect(first).toBe(stableUuid('delivery-1', 'linear:response'));
    expect(first).not.toBe(stableUuid('delivery-1', 'linear:comment'));
    expect(first).not.toBe(stableUuid('delivery-2', 'linear:response'));
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('cuts an answer to what one reply holds, and says so', () => {
    expect(bounded('short')).toBe('short');
    const long = 'x'.repeat(REPLY_MAX + 10);
    expect(bounded(long)).toHaveLength(REPLY_MAX + 3);
    expect(bounded(long).endsWith('\n\n…')).toBe(true);
  });

  it('reads whether a subscription replies', () => {
    expect(replies({})).toBe(false);
    expect(replies({ after: [] })).toBe(false);
    expect(replies({ after: [{ kind: 'reply' }] })).toBe(true);
  });

  it("reads where a reply goes from the event a run's delivery carried, and nothing else", () => {
    expect(replyTarget({ item: { key: 'github:pr:7#3' }, thread: '3200', title: 'x' })).toEqual({
      item: 'github:pr:7#3',
      thread: '3200',
    });
    expect(replyTarget({ item: { key: 'linear:session:abc' } })).toEqual({
      item: 'linear:session:abc',
    });
    // A thread that is not a plain id is dropped, and an event about no item has nowhere to go.
    expect(replyTarget({ item: { key: 'github:pr:7#3' }, thread: '../x' })).toEqual({
      item: 'github:pr:7#3',
    });
    expect(replyTarget({ item: { key: 'github:pr:7#3' }, groupWindow: true })).toBeNull();
    expect(replyTarget({ kind: 'invoice.paid' })).toBeNull();
    expect(replyTarget(null)).toBeNull();
    expect(replyTarget({ item: { key: 'x'.repeat(300) } })).toBeNull();
  });

  it('omits reply guidance for disabled connections and invalid provider targets', () => {
    const target = { item: 'github:pr:7#3' };
    expect(replyInstructions(target, { provider: 'github', kind: 'github_token' })).toBeUndefined();
    expect(replyInstructions(target, { provider: 'webhook' })).toBeUndefined();
    expect(replyInstructions(target, { provider: 'linear' })).toBeUndefined();
    expect(
      replyInstructions({ ...target, thread: '9007199254740993' }, { provider: 'github' }),
    ).toBeUndefined();
  });

  it("reads an answer from a message's text parts, or its plain text", () => {
    expect(
      answerText({
        content: [
          { type: 'think', think: 'hidden' },
          { type: 'text', text: 'First.' },
          { type: 'tool_call', tool_call: {} },
          { type: 'text', text: { value: 'Second.' } },
        ],
      }),
    ).toBe('First.\n\nSecond.');
    expect(answerText({ text: ' Plain. ' })).toBe('Plain.');
    expect(answerText({ content: [], text: '' })).toBe('');
    expect(answerText(null)).toBe('');
  });

  it("reads the answer the run left, through the database's own read, within the run's span", async () => {
    const getRunAnswer = jest.fn(async () => ({ content: [{ type: 'text', text: 'Done.' }] }));
    const read = createAnswerReader(getRunAnswer);
    const from = new Date(1);
    const to = new Date(2);
    await expect(read('convo-1', 'user-1', { from, to })).resolves.toBe('Done.');
    expect(getRunAnswer).toHaveBeenCalledWith({
      user: 'user-1',
      conversationId: 'convo-1',
      from,
      to,
    });
    await expect(createAnswerReader(async () => null)('c', 'u')).resolves.toBe('');
  });
});

describe('posting an ended run back', () => {
  const run = (
    { deps, claimed }: Pick<ReturnType<typeof setup>, 'deps' | 'claimed'>,
    status = 'success',
  ) =>
    deliverReply(deps, {
      ref,
      claimed,
      key: 'delivery-1',
      owner: 'user-1',
      status,
      connection: async () => connection,
    });

  it("posts a run's answer once, under the install, named by the run's delivery", async () => {
    const { deps, claimed, answered, posts } = setup({
      claim: { item: 'github:pr:7#3', thread: '3200' },
    });
    await run({ deps, claimed });
    expect(posts).toEqual([
      [
        connection,
        { item: 'github:pr:7#3', thread: '3200' },
        'The fix looks right.',
        'delivery-1',
        'answer',
      ],
    ]);
    expect(deps.answer).toHaveBeenCalledWith('convo-1', 'user-1', {});
    expect(answered).toEqual([{ state: 'sent' }]);
  });

  it('records why a post was refused, by a stable code', async () => {
    for (const [code, recorded] of [
      ['forbidden', 'reply_forbidden'],
      ['missing', 'reply_missing'],
      ['limited', 'reply_limited'],
      ['credential', 'reply_unavailable'],
      ['unavailable', 'reply_unavailable'],
    ] as const) {
      const { deps, claimed, answered } = setup({ post: async () => ({ ok: false, code }) });
      await run({ deps, claimed });
      expect(answered).toEqual([{ state: 'failed', code: recorded }]);
    }
  });

  it("posts what the run's own row says it ended as, not what a replay says", async () => {
    const { deps, claimed, posts } = setup({ status: 'success' });
    await run({ deps, claimed }, 'skipped_cap');
    expect(posts).toEqual([
      [connection, { item: 'github:pr:7#3' }, 'The fix looks right.', 'delivery-1', 'answer'],
    ]);
  });

  it('posts nothing for a run that did not succeed, to an item that waits on no answer', async () => {
    const { deps, claimed, answered, posts } = setup({ awaits: false });
    await run({ deps, claimed }, 'error');
    expect(posts).toEqual([]);
    expect(answered).toEqual([{ state: 'failed', code: 'run_failed' }]);
  });

  it('tells an item that waits on an answer that the run did not finish', async () => {
    const { deps, claimed, answered, posts } = setup({
      claim: { item: 'linear:session:s' },
      awaits: true,
    });
    await run({ deps, claimed }, 'interrupted');
    expect(posts).toEqual([
      [connection, { item: 'linear:session:s' }, FAILED_REPLY, 'delivery-1', 'error'],
    ]);
    expect(deps.answer).not.toHaveBeenCalled();
    expect(answered).toEqual([{ state: 'sent' }]);
  });

  it('tells an item that waits on an answer that the run wrote none', async () => {
    const { deps, claimed, answered, posts } = setup({ answer: '', awaits: true });
    await run({ deps, claimed });
    expect(posts).toEqual([
      [connection, { item: 'github:pr:7#3' }, EMPTY_REPLY, 'delivery-1', 'error'],
    ]);
    expect(answered).toEqual([{ state: 'sent' }]);
  });

  it('posts nothing when the run left no answer, or has no conversation', async () => {
    const empty = setup({ answer: '' });
    await run(empty);
    expect(empty.posts).toEqual([]);
    expect(empty.answered).toEqual([{ state: 'failed', code: 'reply_empty' }]);
    const none = setup({ conversationId: '' });
    await run(none);
    expect(none.posts).toEqual([]);
    expect(none.answered).toEqual([{ state: 'failed', code: 'reply_empty' }]);
  });

  it('records a provider that is no longer configured, and a connection that is gone', async () => {
    const off = setup({ source: 'none' });
    await run(off);
    expect(off.answered).toEqual([{ state: 'failed', code: 'reply_unconfigured' }]);
    const gone = setup({});
    await deliverReply(gone.deps, {
      ref,
      claimed: gone.claimed,
      key: 'delivery-1',
      owner: 'user-1',
      status: 'success',
      connection: async () => null,
    });
    expect(gone.answered).toEqual([{ state: 'failed', code: 'reply_unconfigured' }]);
  });

  it('never throws, and records a claimed reply that failed on the way as unavailable', async () => {
    const { deps, claimed, answered } = setup({
      post: async () => {
        throw new Error('socket hang up');
      },
    });
    await expect(run({ deps, claimed })).resolves.toBeUndefined();
    expect(answered).toEqual([{ state: 'failed', code: 'reply_unavailable' }]);
  });
});
