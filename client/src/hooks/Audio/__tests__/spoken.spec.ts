import { ContentTypes } from 'librechat-data-provider';
import { spokenText } from '../spoken';

const visual =
  '```visual\n{"kind":"bar","title":"Costs","summary":"Mail costs most.","x":["Mail"],"series":[]}\n```';

describe('spokenText', () => {
  it('reads the sentence of a visual and not its values', () => {
    expect(spokenText(`Look:\n\n${visual}`)).toBe('Look:\n\nMail costs most.');
  });

  it('reads the text of the parts without the reasoning', () => {
    expect(
      spokenText([
        { type: ContentTypes.THINK, think: 'Hm.' },
        { type: ContentTypes.TEXT, text: visual },
      ]),
    ).toBe('Mail costs most.');
  });

  it('has nothing to read without content', () => {
    expect(spokenText()).toBe('');
  });
});
