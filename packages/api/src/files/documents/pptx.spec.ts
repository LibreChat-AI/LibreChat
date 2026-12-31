import JSZip from 'jszip';
import {
  resolveUploadErrorMessage,
  resolveUploadErrorParams,
  resolveUploadErrorStatus,
} from '~/utils/files';
import { UploadRefusalError } from '../upload/errors';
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
  const cell = (content = '', attributes = ''): string =>
    `<a:tc ${attributes}><a:txBody>${content}</a:txBody></a:tc>`;
  const row = (...cells: string[]): string => `<a:tr>${cells.join('')}</a:tr>`;
  const table = (...rows: string[]): string => `<a:tbl>${rows.join('')}</a:tbl>`;

  it('keeps empty fields and quotes multiline text within its cell', async () => {
    const lines = `<a:p>${run('One')}<a:br/>${run('Two')}</a:p>${paragraph('Three')}`;
    const deck = await pptx({
      1: table(
        row(cell(paragraph('Port, "A"')), cell(), cell(paragraph('683'))),
        row(cell(paragraph('שלום')), cell(lines), cell(paragraph('=B2'))),
      ),
    });

    expect(await pptxToText(deck)).toBe('Slide 1\n"Port, ""A""",,683\nשלום,"One\nTwo\nThree",=B2');
  });

  it('keeps the columns beside and below a merged range', async () => {
    const deck = await pptx({
      1: table(
        row(
          cell(paragraph('Area'), 'gridSpan="2" rowSpan="3"'),
          cell('', 'hMerge="1" rowSpan="3"'),
          cell(paragraph('A'), 'rowSpan="2"'),
        ),
        row(
          cell('', 'vMerge="1" gridSpan="2"'),
          cell('', 'hMerge="1" vMerge="1"'),
          cell('', 'vMerge="1"'),
        ),
        row(
          cell('', 'vMerge="1" gridSpan="2"'),
          cell('', 'hMerge="1" vMerge="1"'),
          cell(paragraph('B')),
        ),
        row(cell(paragraph('C')), cell(paragraph('D')), cell(paragraph('E'))),
      ),
    });

    expect(await pptxToText(deck)).toBe('Slide 1\nArea,,A\n,,\n,,B\nC,D,E');
  });

  it('keeps grouped and adjacent tables in order with the surrounding paragraphs', async () => {
    const first = table(row(cell(paragraph('A')), cell(paragraph('B'))));
    const second = table(row(cell(), cell(paragraph('C'))));
    const deck = await pptx({
      1: paragraph('Start, here') + `<p:grpSp>${first}</p:grpSp>` + second + paragraph('End'),
      2: table(row(cell(), cell())),
    });

    expect(await pptxToText(deck)).toBe('Slide 1\nStart, here\nA,B\n\n,C\nEnd');
  });

  it('writes each slide as a numbered block of its paragraphs', async () => {
    const deck = await pptx({
      1: paragraph('Quarterly review') + paragraph('Revenue up') + paragraph('Costs flat'),
      2: paragraph('Next steps'),
    });

    expect(await pptxToText(deck)).toBe(
      'Slide 1\nQuarterly review\nRevenue up\nCosts flat\n\nSlide 2\nNext steps',
    );
  });

  it.each([
    ['another prefix', 'ns0:', 'xmlns:ns0'],
    ['no prefix', '', 'xmlns'],
  ])('reads a slide that writes DrawingML with %s', async (_, prefix, declaration) => {
    const element = (name: string, inner: string): string =>
      `<${prefix}${name}>${inner}</${prefix}${name}>`;
    const rewritten =
      `<${prefix}p ${declaration}="http://schemas.openxmlformats.org/drawingml/2006/main">` +
      element('r', element('t', 'Revenue up')) +
      `<${prefix}br/>` +
      element('r', element('t', 'Costs flat')) +
      `</${prefix}p>`;

    expect(await pptxToText(await pptx({ 1: paragraph('Agenda'), 2: rewritten }))).toBe(
      'Slide 1\nAgenda\n\nSlide 2\nRevenue up\nCosts flat',
    );
  });

  it('leaves out text of another namespace, also under the usual DrawingML prefix', async () => {
    const foreign =
      `<m:t xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">math</m:t>` +
      `<a:t xmlns:a="urn:example:other">other</a:t>`;
    const deck = await pptx({ 1: `<a:p>${foreign}${run('Shown')}</a:p>` });

    expect(await pptxToText(deck)).toBe('Slide 1\nShown');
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

  /** Rewrites one part of a deck whose slide 2 is shown before slide 1. */
  async function edited(part: string, edit: (xml: string) => string): Promise<Buffer> {
    const slides = { 1: paragraph('Agenda'), 2: paragraph('Opening') };
    const zip = await JSZip.loadAsync(await pptx(slides, [2, 1]));
    zip.file(part, edit((await zip.file(part)?.async('string')) ?? ''));
    return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  }
  const shown = 'Slide 1\nOpening\n\nSlide 2\nAgenda';

  it('reads relationships whose elements have a namespace prefix', async () => {
    const deck = await edited('ppt/_rels/presentation.xml.rels', (xml) =>
      xml.replace(/<(\/?)Relationship/g, '<$1ns0:Relationship'),
    );

    expect(await pptxToText(deck)).toBe(shown);
  });

  it('takes the order from the slide list, not from a list of a section', async () => {
    const sections = `<p:extLst><p14:sldIdLst><p14:sldId id="256"/></p14:sldIdLst></p:extLst>`;
    const deck = await edited('ppt/presentation.xml', (xml) =>
      xml.replace('<p:presentation>', `<p:presentation>${sections}`),
    );

    expect(await pptxToText(deck)).toBe(shown);
  });

  it.each([
    ['ppt/presentation.xml', '<p:sldIdLst>', 'Slide 1\nOpening'],
    ['ppt/slides/slide2.xml', '<a:p>', 'Slide 1\nOpening'],
    ['ppt/slides/slide2.xml', '<a:p ', 'Slide 1\nOpening'],
  ])('reads %s in one pass when a comment repeats %s', async (part, tag, start) => {
    const deck = await edited(part, (xml) =>
      xml.replace(/(<p:presentation>|<p:cSld>)/, `$1<!--${tag.repeat(500_000)}-->`),
    );

    expect((await pptxToText(deck)).startsWith(start)).toBe(true);
  });

  it('reads a slide once when the presentation lists it many times', async () => {
    const order = Array.from({ length: 100_000 }, () => 1);

    expect(await pptxToText(await pptx({ 1: paragraph('Only') }, order))).toBe('Slide 1\nOnly');
  });

  it('reads a slide once when two list entries share it', async () => {
    const slides = { 1: paragraph('Agenda'), 2: paragraph('Closing') };
    const deck = await pptx(slides, [2, 1, 3], (id) => `slides/slide${id === 3 ? 2 : id}.xml`);

    expect(await pptxToText(deck)).toBe('Slide 1\nAgenda\n\nSlide 2\nClosing');
  });

  it('reads a slide number once when two files of the package have it', async () => {
    const zip = await JSZip.loadAsync(await pptx({ 1: paragraph('Agenda') }));
    zip.file('ppt/slides/slide01.xml', `<p:sld>${paragraph('Copy')}</p:sld>`);
    const text = await pptxToText(await zip.generateAsync({ type: 'nodebuffer' }));

    expect(text.match(/^Slide \d+$/gm)).toEqual(['Slide 1']);
  });

  it('refuses a slide that is not XML', async () => {
    const deck = await edited('ppt/slides/slide1.xml', () => '<a:p>'.repeat(1000));

    await expect(pptxToText(deck)).rejects.toThrow('unclosed tag');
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

    let thrown: unknown;
    try {
      await pptxToText(await pptx(slides));
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(UploadRefusalError);
    expect(resolveUploadErrorStatus(thrown)).toBe(413);
    expect(resolveUploadErrorMessage(thrown as Error, undefined, false)).toBe(
      'com_error_files_presentation_slide_limit',
    );
    expect(resolveUploadErrorMessage(thrown as Error, undefined, true)).toBe(
      'com_error_files_presentation_slide_limit',
    );
    expect(resolveUploadErrorParams(thrown)).toEqual({ 0: 500 });
  });

  it('rejects a slide entry exceeding the 50MB decompressed limit with 413 and the decompressed limit reason', async () => {
    const zip = new JSZip();
    zip.file('ppt/slides/slide1.xml', `<p:sld>${'a'.repeat(51 * 1024 * 1024)}</p:sld>`, {
      compression: 'DEFLATE',
    });
    const deck = await zip.generateAsync({ type: 'nodebuffer' });

    let thrown: unknown;
    try {
      await pptxToText(deck);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(UploadRefusalError);
    expect(resolveUploadErrorStatus(thrown)).toBe(413);
    expect(resolveUploadErrorMessage(thrown as Error, undefined, false)).toBe(
      'com_error_files_presentation_decompressed_limit',
    );
    expect(resolveUploadErrorMessage(thrown as Error, undefined, true)).toBe(
      'com_error_files_presentation_decompressed_limit',
    );
    expect(resolveUploadErrorParams(thrown)).toEqual({ 0: 50 });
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
