import { countFormattedMessageTokens } from './client';
import { createHistoryPrompt } from './historyPrompt';

const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } };
const pdf = {
  type: 'file',
  file: { filename: 'page.pdf', file_data: 'data:application/pdf;base64,abc' },
};
const words = { type: 'text' as const, text: 'Look at this' };

type Row = Parameters<ReturnType<typeof createHistoryPrompt>['format']>[0];

function read(row: Partial<Row>) {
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
    expect(read({ content, ...media } as Partial<Row>)).toEqual([...content, ...added]);
    expect(content).toHaveLength(2);
  });

  it('sends no empty text part beside a picture', () => {
    const blank = { type: 'text' as const, text: ' ' };
    expect(read({ content: [blank, words], image_urls: [image] } as Partial<Row>)).toEqual([
      words,
      image,
    ]);
    expect(read({ content: [blank], image_urls: [image] } as Partial<Row>)).toEqual([image]);
  });

  it('leaves parts without media and a plain text with media as they were', () => {
    expect(read({ content: [words] } as Partial<Row>)).toEqual([words]);
    expect(read({ text: 'Look at this', image_urls: [image] } as Partial<Row>)).toEqual([
      words,
      image,
    ]);
  });
});
