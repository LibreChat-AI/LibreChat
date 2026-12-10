import JSZip from 'jszip';
import { JSDOM } from 'jsdom';
import type { MetafileConverter } from './metafiles';
import { buildEmf, buildWmf } from './__tests__/emf.helper';
import { pptxToHtml } from './html';

const PNG = 'data:image/png;base64,iVBORw0KGgo=';

/** Deterministic converter for iframe swap tests; real worker conversion is tested in metafiles.spec.ts. */
const stubConverter: MetafileConverter = {
  toSvg: async (_bytes, { idPrefix }) =>
    `<svg xmlns="http://www.w3.org/2000/svg" id="${idPrefix}img"><rect width="10" height="10"/></svg>`,
};

const buildPptx = async (media: Record<string, Buffer> = {}): Promise<Buffer> => {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
  );
  zip.file(
    'ppt/slides/slide1.xml',
    '<p:sld xmlns:p="p" xmlns:a="a"><a:p><a:r><a:t>Title</a:t></a:r></a:p></p:sld>',
  );
  for (const [name, data] of Object.entries(media)) {
    zip.file(name, data);
  }
  return zip.generateAsync({ type: 'nodebuffer' });
};

/**
 * Loads the generated iframe document into jsdom with a fake `pptxPreview`
 * that mimics pptx-preview's metafile output, and resolves once the
 * bootstrap's finalize() has wrapped the slides.
 */
const doms: JSDOM[] = [];

async function runIframe(html: string, innerHtml?: string): Promise<Document> {
  const emfB64 = buildEmf().toString('base64');
  const doc = html.replace(/<script[^>]*src=[^>]*><\/script>/g, '');
  let previewPromise: Promise<{ slides: unknown[] }> | undefined;
  const dom = new JSDOM(doc, {
    runScripts: 'dangerously',
    beforeParse(window) {
      (window as unknown as Record<string, unknown>).pptxPreview = {
        init: (container: HTMLElement) => ({
          preview: () => {
            const wrapper = window.document.createElement('div');
            wrapper.className = 'pptx-preview-slide-wrapper';
            wrapper.innerHTML =
              innerHtml ??
              `<img id="emf" src="data:image/x-emf;base64,${emfB64}">` +
                `<img id="png" src="${PNG}">`;
            container.appendChild(wrapper);
            previewPromise = Promise.resolve({ slides: [{}] });
            return previewPromise;
          },
        }),
      };
    },
  });
  doms.push(dom);
  expect(previewPromise).toBeDefined();
  await previewPromise;
  const { document } = dom.window;
  expect(document.querySelector('.lc-slide-wrap')).not.toBeNull();
  return document;
}

describe('pptx iframe metafile swap (runtime)', () => {
  /* closing the window clears the bootstrap's 8s safety-net timer */
  afterEach(() => doms.splice(0).forEach((d) => d.window.close()));

  test('replaces the x-emf img src with the converted SVG and leaves other images alone', async () => {
    const html = await pptxToHtml(await buildPptx({ 'ppt/media/image1.emf': buildEmf() }), {
      metafileConverter: stubConverter,
    });
    expect(html).toContain('id="lc-metafiles"');
    const document = await runIframe(html);
    expect(document.getElementById('emf')?.getAttribute('src')).toMatch(
      /^data:image\/svg\+xml;base64,/,
    );
    expect(document.getElementById('png')?.getAttribute('src')).toBe(PNG);
    expect(document.getElementById('lc-fallback')?.hasAttribute('hidden')).toBe(true);
  });

  test('swaps x-wmf and uppercase image/* entries and ignores malformed src without aborting', async () => {
    const emf = buildEmf();
    const wmf = buildWmf();
    const html = await pptxToHtml(
      await buildPptx({
        'ppt/media/image1.EMF': emf,
        'ppt/media/image2.wmf': wmf,
      }),
      { metafileConverter: stubConverter },
    );
    const document = await runIframe(
      html,
      `<img id="bad" src="data:image/x-emf;malformed-no-comma">` +
        `<img id="upper-emf" src="data:image/*;base64,${emf.toString('base64')}">` +
        `<img id="wmf" src="data:image/x-wmf;base64,${wmf.toString('base64')}">` +
        `<img id="png" src="${PNG}">`,
    );
    expect(document.getElementById('bad')?.getAttribute('src')).toBe(
      'data:image/x-emf;malformed-no-comma',
    );
    expect(document.getElementById('upper-emf')?.getAttribute('src')).toMatch(
      /^data:image\/svg\+xml;base64,/,
    );
    expect(document.getElementById('wmf')?.getAttribute('src')).toMatch(
      /^data:image\/svg\+xml;base64,/,
    );
    expect(document.getElementById('png')?.getAttribute('src')).toBe(PNG);
    expect(document.getElementById('lc-fallback')?.hasAttribute('hidden')).toBe(true);
  });

  test('without a metafile map the emf src is unchanged and the fallback stays hidden', async () => {
    const html = await pptxToHtml(await buildPptx(), { metafileConverter: stubConverter });
    expect(html).not.toContain('id="lc-metafiles"');
    const document = await runIframe(html);
    expect(document.getElementById('emf')?.getAttribute('src')).toMatch(
      /^data:image\/x-emf;base64,/,
    );
    expect(document.getElementById('png')?.getAttribute('src')).toBe(PNG);
    expect(document.getElementById('lc-fallback')?.hasAttribute('hidden')).toBe(true);
  });

  test('swaps metafiles on late slides appended after the safety-net timer settles', async () => {
    const emf = buildEmf();
    const emfB64 = emf.toString('base64');
    const html = await pptxToHtml(await buildPptx({ 'ppt/media/image1.emf': emf }), {
      metafileConverter: stubConverter,
    });
    const doc = html.replace(/<script[^>]*src=[^>]*><\/script>/g, '');
    let fireSafetyNet: (() => void) | undefined;
    let resolvePreview: ((value: { slides: unknown[] }) => void) | undefined;
    let previewPromise: Promise<{ slides: unknown[] }> | undefined;
    let renderBox: HTMLElement | undefined;

    const dom = new JSDOM(doc, {
      runScripts: 'dangerously',
      beforeParse(window) {
        const origSetTimeout = window.setTimeout.bind(window);
        window.setTimeout = ((fn: () => void, ms?: number) => {
          if (ms === 8000) {
            fireSafetyNet = fn;
            return 1;
          }
          return origSetTimeout(fn, ms);
        }) as unknown as typeof window.setTimeout;
        (window as unknown as Record<string, unknown>).pptxPreview = {
          init: (container: HTMLElement) => ({
            preview: () => {
              previewPromise = new Promise<{ slides: unknown[] }>((resolve) => {
                resolvePreview = resolve;
                renderBox = container;
                const first = window.document.createElement('div');
                first.className = 'pptx-preview-slide-wrapper';
                first.textContent = 'Slide 1';
                container.appendChild(first);
              });
              return previewPromise;
            },
          }),
        };
      },
    });
    doms.push(dom);

    expect(fireSafetyNet).toBeDefined();
    expect(previewPromise).toBeDefined();
    fireSafetyNet!();
    expect(dom.window.document.querySelectorAll('.lc-slide-wrap')).toHaveLength(1);

    const late = dom.window.document.createElement('div');
    late.className = 'pptx-preview-slide-wrapper';
    late.innerHTML = `<img id="late-emf" src="data:image/x-emf;base64,${emfB64}">`;
    renderBox!.appendChild(late);
    resolvePreview!({ slides: [{}, {}] });

    await previewPromise;
    expect(dom.window.document.querySelectorAll('.lc-slide-wrap')).toHaveLength(2);
    expect(dom.window.document.getElementById('late-emf')?.getAttribute('src')).toMatch(
      /^data:image\/svg\+xml;base64,/,
    );
  });
});
