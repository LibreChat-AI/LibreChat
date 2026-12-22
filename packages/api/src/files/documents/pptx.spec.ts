import JSZip from 'jszip';
import { pptxToText, readSlides } from './pptx';

const run = (text: string): string => `<a:r><a:t>${text}</a:t></a:r>`;

/** One paragraph made of the given runs; no runs makes an empty paragraph. */
const paragraph = (...runs: string[]): string => `<a:p>${runs.map(run).join('')}</a:p>`;

/**
 * A package holding one slide part per entry of `slides`, keyed by the number in its file name.
 * `order` lists those numbers as the presentation shows them; without it the package has no
 * slide list. `target` writes the relationship target of a slide, `slideId` its list entry.
 */
async function pptx(
  slides: Record<number, string>,
  order?: number[],
  target = (number: number): string => `slides/slide${number}.xml`,
  slideId = (number: number): string => `<p:sldId id="${255 + number}" r:id="rId${number}"/>`,
): Promise<Buffer> {
  const zip = new JSZip();
  if (order) {
    zip.file(
      'ppt/presentation.xml',
      `<p:presentation><p:sldMasterIdLst><p:sldMasterId id="1" r:id="rId100"/></p:sldMasterIdLst>` +
        `<p:sldIdLst>${order.map(slideId).join('')}</p:sldIdLst>` +
        `</p:presentation>`,
    );
    zip.file(
      'ppt/_rels/presentation.xml.rels',
      `<Relationships><Relationship Id="rId100" Target="slideMasters/slideMaster1.xml"/>` +
        `${order.map((number) => `<Relationship Id="rId${number}" Target="${target(number)}"/>`).join('')}` +
        `</Relationships>`,
    );
  }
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

  it('follows the presentation order and numbers slides by position', async () => {
    const slides = { 1: paragraph('Agenda'), 2: paragraph('Closing'), 3: paragraph('Opening') };

    expect(await pptxToText(await pptx(slides, [3, 1, 2]))).toBe(
      'Slide 1\nOpening\n\nSlide 2\nAgenda\n\nSlide 3\nClosing',
    );
  });

  it('leaves out a slide part the presentation does not list', async () => {
    const slides = { 1: paragraph('Shown'), 2: paragraph('Removed') };

    expect(await pptxToText(await pptx(slides, [1]))).toBe('Slide 1\nShown');
  });

  it.each(['<p:sldIdLst/>', '<p:sldIdLst />', '<p:sldIdLst></p:sldIdLst>'])(
    'returns no text when the presentation lists no slides: %s',
    async (list) => {
      const zip = await JSZip.loadAsync(await pptx({ 1: paragraph('Removed') }, []));
      zip.file('ppt/presentation.xml', `<p:presentation>${list}</p:presentation>`);

      expect(await pptxToText(await zip.generateAsync({ type: 'nodebuffer' }))).toBe('');
    },
  );

  it('resolves a slide target written relative to the current folder', async () => {
    const slides = { 1: paragraph('Agenda'), 2: paragraph('Opening') };
    const deck = await pptx(slides, [2, 1], (number) =>
      number === 2 ? './slides/slide2.xml' : 'slides/slide1.xml',
    );

    expect(await pptxToText(deck)).toBe('Slide 1\nOpening\n\nSlide 2\nAgenda');
  });

  it('falls back to file-name order when a listed slide target cannot be resolved', async () => {
    const slides = { 1: paragraph('Agenda'), 2: paragraph('Opening') };
    const deck = await pptx(slides, [2, 1], (number) =>
      number === 2 ? '../ppt/slides/slide2.xml' : 'slides/slide1.xml',
    );

    expect(await pptxToText(deck)).toBe('Slide 1\nAgenda\n\nSlide 2\nOpening');
  });

  it('reads slide ids in either quote style and with spaces around the equals sign', async () => {
    const slides = { 1: paragraph('Agenda'), 2: paragraph('Closing'), 3: paragraph('Opening') };
    const ids: Record<number, string> = {
      1: `<p:sldId id='256' r:id='rId1'/>`,
      2: `<p:sldId id = "257" r:id = "rId2"/>`,
      3: `<p:sldId id="258" r:id="rId3"/>`,
    };

    expect(await pptxToText(await pptx(slides, [3, 1, 2], undefined, (id) => ids[id]))).toBe(
      'Slide 1\nOpening\n\nSlide 2\nAgenda\n\nSlide 3\nClosing',
    );
  });

  it('falls back to file-name order when a listed slide has no relationship id', async () => {
    const slides = { 1: paragraph('Agenda'), 2: paragraph('Opening') };
    const entry = (id: number) => (id === 1 ? '<p:sldId id="256"/>' : `<p:sldId r:id="rId${id}"/>`);

    expect(await pptxToText(await pptx(slides, [2, 1], undefined, entry))).toBe(
      'Slide 1\nAgenda\n\nSlide 2\nOpening',
    );
  });

  it('falls back to file-name order when the package has no slide list', async () => {
    const deck = await pptx({ 10: paragraph('Tenth'), 2: paragraph('Second') });

    expect(await pptxToText(deck)).toBe('Slide 1\nSecond\n\nSlide 2\nTenth');
  });

  it('rejects a deck over the slide limit instead of dropping slides', async () => {
    const slides: Record<number, string> = {};
    for (let number = 1; number <= 501; number++) {
      slides[number] = paragraph(`Slide text ${number}`);
    }

    await expect(pptxToText(await pptx(slides))).rejects.toThrow(
      'Presentation exceeds the 500 slide document parser limit.',
    );
  });

  it('joins the runs of one paragraph and decodes XML entities', async () => {
    const deck = await pptx({ 1: paragraph('R&amp;D ', '&lt;draft&gt;') });

    expect(await pptxToText(deck)).toBe('Slide 1\nR&D <draft>');
  });

  it('decodes numeric character references and leaves invalid ones as written', async () => {
    const deck = await pptx({ 1: paragraph('It&#8217;s 5&#xA0;&#x20AC; &amp;#65; &#x110000;') });

    expect(await pptxToText(deck)).toBe('Slide 1\nIt\u2019s 5\u00a0\u20ac &#65; &#x110000;');
  });

  it('keeps a soft line break inside a paragraph', async () => {
    const deck = await pptx({
      1: `<a:p>${run('First line')}<a:br><a:rPr lang="en-US"/></a:br>${run('Second line')}<a:br/></a:p>`,
    });

    expect(await pptxToText(deck)).toBe('Slide 1\nFirst line\nSecond line');
  });

  it('leaves out slides without text and keeps the positions of the others', async () => {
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

  it('keeps file-name numbering and stops at the slide limit, as the preview expects', async () => {
    const slides: Record<number, string> = {};
    for (let number = 1; number <= 501; number++) {
      slides[number] = paragraph(`Slide text ${number}`);
    }
    const read = await readSlides(await pptx(slides, [2, 1]));

    expect(read).toHaveLength(500);
    expect(read.slice(0, 2).map((slide) => slide.number)).toEqual([1, 2]);
  });
});
