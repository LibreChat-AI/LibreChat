import type { TMessage } from 'librechat-data-provider';
import { stampSteerPartMedia, collectSteerStampTargets } from './steering';
import { createHistoryPrompt } from './historyPrompt';

type Row = Parameters<ReturnType<typeof createHistoryPrompt>['format']>[0];

const steer = { type: 'steer', steer: 'Go on', steerId: 's1', quotes: ['a line'] };
const pluginContext = [{ plugin: 'Notes', text: 'It ships on Friday.' }];

const answer = (part: object): Row => ({
  role: 'assistant',
  messageId: 'answer',
  isCreatedByUser: false,
  tokenCount: 5,
  content: [part] as TMessage['content'],
});

/** What a model reads of the message: the assembled text, not the stored fields beside it. */
const read = (rows: ReturnType<ReturnType<typeof createHistoryPrompt>['memory']>) =>
  rows?.map(({ content }) =>
    Array.isArray(content) ? content.map((part) => ('media' in part ? part.media : part)) : content,
  );

/** The prompt of a history, and the copy that memory learns from. */
async function build(row: Row) {
  const history = createHistoryPrompt({
    req: {},
    agents: [],
    messages: [row],
    encoding: 'o200k_base',
    countTokens: () => 5,
  });
  const prompt = [history.format(row, 0, undefined).message];
  const stamp = { client: {} as never, user: undefined, getFiles: async () => [] };
  await stampSteerPartMedia({
    ...stamp,
    payload: prompt,
    targets: collectSteerStampTargets(prompt, false, { config: undefined }),
  });
  const memory = history.memory(prompt);
  if (memory) await stampSteerPartMedia({ ...stamp, payload: memory, resendFiles: false });
  return { prompt: read(prompt), memory: memory && read(memory) };
}

describe('the copy of a history that memory learns from', () => {
  it('goes without what plugins added to a message into an answer, and keeps its quotes', async () => {
    const { prompt, memory } = await build(answer({ ...steer, pluginContext }));
    expect(JSON.stringify(prompt)).toContain('It ships on Friday.');
    expect(memory).toEqual([[[{ type: 'text', text: '> a line\n\nGo on' }]]]);
  });

  it('is not needed where no plugin added anything', async () => {
    const { memory } = await build(answer(steer));
    expect(memory).toBeNull();
  });
});
