import type { StoredContentPart } from './types/content';
import { withoutFilePlaceholders, withoutFilePlaces } from './placeholders';
import { ContentTypes } from './types/runs';
import { getSpeechText } from './parsers';

const text = (value: string): StoredContentPart => ({ type: ContentTypes.TEXT, text: value });
const content = [text('Look at this'), text('[Image]'), text('[File: a [1].pdf]'), text('Well?')];

describe('withoutFilePlaceholders', () => {
  it('leaves out what stands for the files and keeps the place of every other part', () => {
    const shown = withoutFilePlaceholders(content, [{ parts: [1] }, { parts: [2] }]);
    expect(shown).toHaveLength(4);
    expect(Object.entries(shown ?? [])).toEqual([
      ['0', content[0]],
      ['3', content[3]],
    ]);
    expect(content[1]).toEqual(text('[Image]'));
  });

  it('leaves out only the places of the files that it is given', () => {
    const shown = withoutFilePlaceholders(content, [{ parts: [2] }]);
    expect(Object.keys(shown ?? [])).toEqual(['0', '1', '3']);
  });

  it.each([
    ['no files', undefined],
    ['a file without places', [{ file_id: 'a' }]],
    ['the place of a text', [{ parts: [0, 3] }]],
    ['a place outside the message', [{ parts: [4, -1] }]],
    ['something else than places', [{ parts: ['1', 1.5, null] }, { parts: 1 }, null, 'file']],
  ])('returns the same content for %s', (_, files) => {
    expect(withoutFilePlaceholders(content, files)).toBe(content);
  });

  it('shows a placeholder that the person replaced', () => {
    const edited = [content[0], text('The picture is gone')];
    expect(withoutFilePlaceholders(edited, [{ parts: [1] }])).toBe(edited);
  });

  it('is what Read Aloud speaks', () => {
    const files = [{ parts: [1] }, { parts: [2] }];
    expect(getSpeechText({ content, files })).toBe('Look at this Well?');
  });
});

describe('withoutFilePlaces', () => {
  it('drops the places and nothing else', () => {
    const files = [{ file_id: 'a', parts: [1] }, { file_id: 'b' }];
    expect(withoutFilePlaces(files)).toEqual([{ file_id: 'a' }, { file_id: 'b' }]);
    expect(files[0].parts).toEqual([1]);
  });
});
