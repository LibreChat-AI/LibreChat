import JSZip from 'jszip';
import { pptxToText, readSlides } from './pptx';

const run = (text: string): string => `<a:r><a:t>${text}</a:t></a:r>`;

/** One paragraph made of the given runs; no runs makes an empty paragraph. */
const paragraph = (...runs: string[]): string => `<a:p>${runs.map(run).join('')}</a:p>`;

/** A package holding one slide part per entry of `slides`, keyed by slide number. */
async function pptx(slides: Record<number, string>): Promise<Buffer> {
  const zip = new JSZip();
  for (const [number, body] of Object.entries(slides)) {
    zip.file(
      `ppt/slides/slide${number}.xml`,
      `<?xml version="1.0" encoding="UTF-8"?>` +
        `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"` +
        ` xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
        `<p:cSld><p:spTree><p:sp><p:txBody>${body}</p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
    );
  }
  zip.file('ppt/notesSlides/notesSlide1.xml', `<p:notes>${paragraph('Speaker note')}</p:notes>`);
  zip.file('docProps/core.xml', '<core/>');
  return zip.generateAsync({ type: 'nodebuffer' });
}

describe('pptxToText', () => {
  it('writes each slide as a numbered block of its paragraphs', async () => {
    const deck = await pptx({
      1: paragraph('Quarterly review') + paragraph('Revenue up') + paragraph('Costs flat'),
      2: paragraph('Next steps'),
    });

    expect(await pptxToText(deck)).toBe(
      'Slide 1\nQuarterly review\nRevenue up\nCosts flat\n\nSlide 2\nNext steps',
    );
  });

  it('orders slides by number, not by their place in the archive', async () => {
    const deck = await pptx({ 10: paragraph('Tenth'), 2: paragraph('Second') });

    expect(await pptxToText(deck)).toBe('Slide 2\nSecond\n\nSlide 10\nTenth');
  });

  it('joins the runs of one paragraph and decodes XML entities', async () => {
    const deck = await pptx({ 1: paragraph('R&amp;D ', '&lt;draft&gt;') });

    expect(await pptxToText(deck)).toBe('Slide 1\nR&D <draft>');
  });

  it('leaves out slides without text and keeps the numbers of the others', async () => {
    const deck = await pptx({ 1: paragraph('Intro'), 2: paragraph(), 3: paragraph('Outro') });

    expect(await pptxToText(deck)).toBe('Slide 1\nIntro\n\nSlide 3\nOutro');
  });

  it('returns no text for a deck whose slides hold none', async () => {
    expect(await pptxToText(await pptx({ 1: paragraph(), 2: '' }))).toBe('');
  });

  it('reads slide parts only, not speaker notes', async () => {
    expect(await pptxToText(await pptx({ 1: paragraph('Visible') }))).not.toContain('Speaker note');
  });
});

describe('readSlides', () => {
  it('splits each slide into its first paragraph and the rest', async () => {
    const deck = await pptx({ 1: paragraph('Title') + paragraph('One') + paragraph('Two') });

    expect(await readSlides(deck)).toEqual([{ number: 1, title: 'Title', body: ['One', 'Two'] }]);
  });
});
