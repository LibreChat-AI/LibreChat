import { ContentTraversalLimitError, isContentTraversalProtected } from './nested';
import { extractEventContent } from './event';

describe('extractEventContent', () => {
  it('reads the input and every name and value of the payload', () => {
    const fragments = extractEventContent({
      input: 'Look at this',
      event: { payload: { title: 'A title', type: 'kind', tags: ['one', 2, null] } },
    });
    expect(fragments.map(({ path, text }) => [path, text])).toEqual([
      ['/input', 'Look at this'],
      ['/event/payload/title', 'title'],
      ['/event/payload/type', 'type'],
      ['/event/payload/tags', 'tags'],
      ['/event/payload/title', 'A title'],
      ['/event/payload/type', 'kind'],
      ['/event/payload/tags/0', 'one'],
    ]);
    expect(new Set(fragments.map(({ source, field }) => `${source}.${field}`))).toEqual(
      new Set(['message.text']),
    );
  });

  it('reads a payload that is a text', () => {
    expect(extractEventContent({ event: { payload: 'plain' } })).toMatchObject([{ text: 'plain' }]);
  });

  it.each([null, undefined, {}, { input: 7, event: null }])('finds no text in %j', (body) => {
    expect(extractEventContent(body)).toEqual([]);
  });

  it('refuses a payload that is too large to read whole where a filter blocks', () => {
    const payload = Array.from({ length: 5_000 }, (_, index) => `item ${index}`);
    let error: unknown;
    try {
      extractEventContent({ input: 'Go', event: { payload } });
    } catch (caught) {
      error = caught;
    }
    if (!(error instanceof ContentTraversalLimitError)) throw error;
    const limit = error;
    const customPatterns = [{ id: 'a', label: 'a', regex: 'a' }];
    const isProtected = (action: 'audit' | 'block') =>
      isContentTraversalProtected({
        error: limit,
        filters: { messages: { pii: { action, customPatterns } } },
      });
    expect(isProtected('block')).toBe(true);
    expect(isProtected('audit')).toBe(false);
  });
});
