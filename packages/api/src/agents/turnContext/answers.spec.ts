import type { TurnContextRequest } from './prepare';
import type { RunHistoryMessage } from './run';
import type { ContextEntry } from './registry';
import { prepareRetainedAnswers } from '../hitl/answers';
import { createHistoryPrompt } from '../historyPrompt';
import { prepareTurnContext } from './prepare';

const ASK = 'ask_user_question';
const WINDOW = 10_000;
const TOLD = 'Q: Which colour?\nA: Blue';
const NOTE = { key: 'answers', value: JSON.stringify({ sets: [TOLD] }) };

const ask = (question: string, output: string, rest: object = {}) => ({
  type: 'tool_call',
  tool_call: { id: question, name: ASK, args: JSON.stringify({ question }), output, ...rest },
});
const text = (words: string) => ({ type: 'text', text: words });
const summary = { type: 'summary', text: 'Until now', tokenCount: 5 };

type Row = Partial<RunHistoryMessage> & { messageId: string; tokenCount?: number };
const person = (messageId: string, rest: Partial<Row> = {}): Row => ({
  messageId,
  isCreatedByUser: true,
  content: [text(messageId)],
  tokenCount: 10,
  ...rest,
});
const reply = (messageId: string, content: object[], rest: Partial<Row> = {}): Row => ({
  messageId,
  isCreatedByUser: false,
  content: content as Row['content'],
  tokenCount: 10,
  ...rest,
});

const agent = (rest: object = {}) => ({
  id: 'agent',
  provider: 'openAI',
  toolDefinitions: [{ name: ASK }],
  maxContextTokens: WINDOW,
  ...rest,
});

interface Turn {
  /** The whole branch, where a summary cuts what the prompt is made of. */
  branch?: Row[];
  opts?: { isEdited?: boolean; isRegenerate?: boolean };
  reused?: readonly ContextEntry[];
  primary?: ReturnType<typeof agent>;
  peers?: ReturnType<typeof agent>[];
  config?: object;
}

/** Plays one turn through the history pass of web chat, and says what it sends and stores. */
async function play(rows: Row[], turn: Turn = {}) {
  const { branch = rows, opts, reused, primary = agent(), peers = [], config = {} } = turn;
  const req: TurnContextRequest = { user: { id: 'person' }, config };
  const answers = await prepareRetainedAnswers({
    branch,
    config: undefined,
    countTokens: (words) => words.length,
  });
  const last = rows[rows.length - 1];
  const context = await prepareTurnContext({
    req,
    answers,
    agent: primary,
    agents: peers,
    messages: rows,
    opts,
    ...(reused && { reusedUserMessage: { id: last.messageId, contextUpdates: reused } }),
    conversationId: 'chat',
    memories: Promise.resolve(undefined),
    db: { getConvoContextAnchor: async () => [] },
  });
  const counts: Record<number, number> = {};
  const history = createHistoryPrompt({
    req: {},
    messages: rows as never,
    agents: [],
    encoding: 'o200k_base',
    countTokens: () => 10,
  });
  const prompt = rows.map((row, i) => {
    const { message, prompt: count } = history.format(row as never, i);
    counts[i] = count;
    return message;
  });
  history.complete(prompt, counts, undefined, context?.ledger);
  const sent = prompt.map(({ content }) => JSON.stringify(content));
  const stored = req.turnContextUpdates?.entries.filter(({ key }) => key === 'answers');
  return {
    sent,
    stored,
    apart: answers.block,
    /** The messages that hold the answer in a note. */
    noted: sent.flatMap((words, i) => (words.includes('A: Blue') ? [rows[i].messageId] : [])),
  };
}

const asked = [person('u1'), reply('a1', [ask('Which colour?', 'Blue'), text('Fine')])];

describe('the answers to questions of earlier turns', () => {
  it('are not told where the model reads the result of the question', async () => {
    const turn = await play([...asked, person('u2')]);
    expect(turn.noted).toEqual([]);
    expect(turn.stored).toEqual([]);
    expect(turn.apart).toBeUndefined();
  });

  it.each<[string, Turn]>([
    ['the agent lost the tool', { primary: agent({ toolDefinitions: [] }) }],
    ['the result is longer than results may be', { primary: agent({ maxToolResultChars: 50 }) }],
    ['another agent reads the chat too', { peers: [agent({ id: 'peer' })] }],
    [
      'old results are trimmed',
      { config: { summarization: { contextPruning: { enabled: true } } } },
    ],
    ['the size of the context is not known', { primary: agent({ maxContextTokens: undefined }) }],
  ])('are told with the new message when %s', async (_why, turn) => {
    const { noted, stored } = await play([...asked, person('u2')], turn);
    expect(noted).toEqual(['u2']);
    expect(stored).toEqual([NOTE]);
  });

  it('are told when the provider was sent shortened results before', async () => {
    const fading = { v: 2, budgetTokens: 100, masked: true } as const;
    const rows = [asked[0], { ...asked[1], contextMeta: { fading } }, person('u2')];
    expect((await play(rows)).noted).toEqual(['u2']);
  });

  it('are told once the history is half as long as where a summary starts, and only then', async () => {
    /** A summary starts at 85 % of the window. */
    const half = (WINDOW * 0.85) / 2;
    const long = (tokenCount: number) => [asked[0], { ...asked[1], tokenCount }, person('u2')];
    expect((await play(long(half - 100))).noted).toEqual([]);
    const rows = long(half);
    const turn = await play(rows);
    expect(turn.noted).toEqual(['u2']);

    const next = [
      ...rows.slice(0, 2),
      person('u2', { contextUpdates: turn.stored }),
      reply('a2', [text('Yes')]),
      person('u3'),
    ];
    const later = await play(next);
    expect(later.noted).toEqual(['u2']);
    expect(later.stored).toEqual([]);
    expect(later.sent.slice(0, 3)).toEqual(turn.sent);
  });

  it('follow the admin who lets a summary start earlier', async () => {
    const rows = [asked[0], { ...asked[1], tokenCount: 1200 }, person('u2')];
    const config = { summarization: { compaction: { threshold: 0.2 } } };
    expect((await play(rows)).noted).toEqual([]);
    expect((await play(rows, { config })).noted).toEqual(['u2']);
  });

  it('are told after a summary, and again after the next one', async () => {
    const first = [...asked, person('u2'), reply('a2', [summary, text('On')]), person('u3')];
    const turn = await play(first.slice(3), { branch: first });
    expect(turn.noted).toEqual(['u3']);

    const told = person('u3', { contextUpdates: turn.stored });
    const second = [...first.slice(0, 4), told, reply('a3', [text('Yes')]), person('u4')];
    const kept = await play(second.slice(3), { branch: second });
    expect(kept.noted).toEqual(['u3']);
    expect(kept.sent.slice(0, 2)).toEqual(turn.sent);

    const third = [...second, reply('a4', [summary, text('On')]), person('u5')];
    expect((await play(third.slice(7), { branch: third })).noted).toEqual(['u5']);
  });

  it('are told by a message that no longer fits the window again', async () => {
    const rows = [
      ...asked,
      person('u2', { contextUpdates: [NOTE] }),
      reply('a2', [text('Long')], { tokenCount: WINDOW }),
      person('u3'),
    ];
    expect((await play(rows)).stored).toEqual([NOTE]);
  });

  it('keep an answer that was changed later behind the one it replaces', async () => {
    const rows = [
      ...asked,
      person('u2', { contextUpdates: [NOTE] }),
      reply('a2', [ask('Which colour?', 'Red')]),
      person('u3'),
    ];
    const { sent, stored } = await play(rows, { primary: agent({ toolDefinitions: [] }) });
    expect(stored).toEqual([
      { key: 'answers', value: JSON.stringify({ sets: ['Q: Which colour?\nA: Red'] }) },
    ]);
    expect(sent[2]).toContain('A: Blue');
    expect(sent[4]).not.toContain('A: Blue');
  });

  it('tell several questions of one turn together', async () => {
    const questions = [
      { id: 'colour', question: 'Which colour?' },
      { id: 'size', question: 'Which size?' },
    ];
    const both = ask('both', JSON.stringify({ answers: { size: 'Small', colour: 'Blue' } }), {
      args: JSON.stringify({ questions }),
    });
    const rows = [asked[0], reply('a1', [both]), person('u2')];
    const { stored } = await play(rows, { primary: agent({ toolDefinitions: [] }) });
    const sets = [`${TOLD}\n\nQ: Which size?\nA: Small`];
    expect(stored).toEqual([{ key: 'answers', value: JSON.stringify({ sets }) }]);
  });

  it('say nothing of a question that was refused or never answered', async () => {
    const parts = [
      ask('Which colour?', 'Wrong shape', { inputValidationError: true }),
      ask('Which size?', 'Error', { runStepStatus: 'failed' }),
      ask('Which shape?', ''),
    ];
    const rows = [asked[0], reply('a1', parts), person('u2')];
    const { stored } = await play(rows, { primary: agent({ toolDefinitions: [] }) });
    expect(stored).toEqual([]);
  });

  it('are gone from a message once the question is not on the branch any more', async () => {
    const rows = [
      person('u1'),
      reply('a1', [text('Fine')]),
      person('u2', { contextUpdates: [NOTE] }),
      reply('a2', [text('Yes')]),
      person('u3'),
    ];
    const { noted, stored } = await play(rows);
    expect(noted).toEqual([]);
    expect(stored).toEqual([]);
  });

  it('stand apart and are not stored when a turn sends no message', async () => {
    const rows = [reply('a2', [summary, text('On')])];
    const branch = [...asked, person('u2'), ...rows];
    const turn = await play(rows, { branch, opts: { isEdited: true } });
    expect(turn.apart).toContain(TOLD);
    expect(turn.stored).toBeUndefined();
  });

  it('do not stand apart only because the chat is long', async () => {
    const rows = [
      asked[0],
      { ...asked[1], tokenCount: WINDOW * 0.6 },
      person('u2'),
      reply('a2', [text('Half')]),
    ];
    expect((await play(rows, { opts: { isEdited: true } })).apart).toBeUndefined();
  });

  it('read the same when the message that tells them is answered again', async () => {
    const rows = [...asked, person('u2')];
    const primary = agent({ toolDefinitions: [] });
    const turn = await play(rows, { primary });
    const again = await play(rows, {
      primary,
      opts: { isRegenerate: true },
      reused: turn.stored,
    });
    expect(again.sent).toEqual(turn.sent);
    expect(again.stored).toBeUndefined();
    expect(again.apart).toBeUndefined();
  });
});
