import type { TMessage } from 'librechat-data-provider';
import { stampSteerPartMedia, collectSteerStampTargets } from './steering';
import { countFormattedMessageTokens } from './client';
import { createHistoryPrompt } from './historyPrompt';
import { sentFileIds } from '~/files/encode/utils';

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

const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } };
const pdf = {
  type: 'file',
  file: { filename: 'page.pdf', file_data: 'data:application/pdf;base64,abc' },
};
const words = { type: 'text' as const, text: 'Look at this' };

function format(row: Partial<Row>) {
  const message = { role: 'user', isCreatedByUser: true, messageId: 'm1', ...row } as Row;
  const history = createHistoryPrompt({
    req: {},
    messages: [message],
    agents: [],
    encoding: 'o200k_base',
    countTokens: countFormattedMessageTokens,
  });
  return history.format(message, 0).message.content;
}

describe('createHistoryPrompt', () => {
  it.each([
    ['an image', { image_urls: [image] }, [image]],
    ['a document', { documents: [pdf] }, [pdf]],
    ['both', { image_urls: [image], documents: [pdf] }, [pdf, image]],
  ])('keeps the stored parts of a question beside %s', (_name, media, added) => {
    const content = [words, { type: 'text' as const, text: '[Image]' }];
    expect(format({ content, ...media } as Partial<Row>)).toEqual([...content, ...added]);
    expect(content).toHaveLength(2);
  });

  it('leaves out the placeholders of the files that it sends, and no others', () => {
    const content = [words, { type: 'text' as const, text: '[Image]' }];
    const other = { type: 'text' as const, text: '[File: gone.pdf]' };
    const files = [
      { file_id: 'a', parts: [1] },
      { file_id: 'b', parts: [2] },
    ];
    const row = { content: [...content, other], files, image_urls: [image] };
    expect(format({ ...row, [sentFileIds]: new Set(['a']) } as Partial<Row>)).toEqual([
      words,
      other,
      image,
    ]);
    expect(format(row as Partial<Row>)).toEqual([...content, other, image]);
  });

  it('sends a picture alone when the question held nothing else', () => {
    const files = [{ file_id: 'a', parts: [0] }];
    const content = [{ type: 'text' as const, text: '[Image]' }];
    const row = { content, files, [sentFileIds]: new Set(['a']), image_urls: [image] };
    expect(format(row as Partial<Row>)).toEqual([image]);
  });

  it('sends no empty text part beside a picture', () => {
    const blank = { type: 'text' as const, text: ' ' };
    expect(format({ content: [blank, words], image_urls: [image] } as Partial<Row>)).toEqual([
      words,
      image,
    ]);
    expect(format({ content: [blank], image_urls: [image] } as Partial<Row>)).toEqual([image]);
  });

  it('leaves parts without media and a plain text with media as they were', () => {
    expect(format({ content: [words] } as Partial<Row>)).toEqual([words]);
    expect(format({ text: 'Look at this', image_urls: [image] } as Partial<Row>)).toEqual([
      words,
      image,
    ]);
  });
});
