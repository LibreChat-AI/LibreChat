import yauzl from 'yauzl';
import { SaxesParser } from 'saxes';
import { megabyte } from 'librechat-data-provider';

/**
 * Maximum decompressed size we'll accept from a single PPTX entry. Mirrors the
 * `ODT_MAX_DECOMPRESSED_SIZE` cap in `crud.ts` — both pptx and odt are zip
 * archives whose central directory's `uncompressedSize` cannot be trusted.
 */
const PPTX_MAX_ENTRY_SIZE = 50 * megabyte;

/** Cap on the number of slides we'll read — pathological decks bail early. The preview
 *  stops there; text extraction refuses the deck rather than drop slides unseen. */
const PPTX_MAX_SLIDES = 500;

const PRESENTATION = 'ppt/presentation.xml';
const RELATIONSHIPS = 'ppt/_rels/presentation.xml.rels';

export interface PptxSlide {
  number: number;
  title: string;
  body: string[];
}

interface PptxParts {
  /** Slide parts by the number in their file name, at most `PPTX_MAX_SLIDES`. */
  slides: Array<{ number: number; xml: string }>;
  /** The presentation part and its relationships, which together hold the slide order. */
  presentation?: string;
  relationships?: string;
  /** Whether the package holds more slides than were read. */
  truncated: boolean;
}

/**
 * Stream `ppt/slides/slide*.xml` out of a PPTX buffer using yauzl. Mirrors
 * the anti-zip-bomb pattern used by `extractOdtContentXml` in `crud.ts` —
 * counts real decompressed bytes mid-inflate so a falsified central-directory
 * `uncompressedSize` cannot bypass the cap. Returns slides in slide-number
 * order, plus the two parts that hold the presentation order; ignores
 * everything else in the archive.
 *
 * Uses `yauzl.fromBuffer` (no disk I/O) — the safety pre-flight in
 * `assertSafeZipSize` already proved the buffer is well-formed enough
 * to walk, and fromBuffer keeps the hot path memory-only.
 */
function extractPptxParts(buffer: Buffer): Promise<PptxParts> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (err, zipfile) => {
      if (err) {
        return reject(err);
      }
      if (!zipfile) {
        return reject(new Error('Failed to open PPTX buffer'));
      }

      let settled = false;
      const parts: PptxParts = { slides: [], truncated: false };
      const finish = (error: Error | null) => {
        if (settled) {
          return;
        }
        settled = true;
        try {
          zipfile.close();
        } catch {
          /* zipfile.close() is best-effort — yauzl will throw if a
           * stream is mid-flight. We've already settled the outer
           * promise, so swallow this so the original error (if any)
           * isn't replaced by a close-time exception. Mirrors
           * `assertSafeZipSize`'s defensive pattern in zipSafety.ts. */
        }
        if (error) {
          reject(error);
        } else {
          parts.slides.sort((a, b) => a.number - b.number);
          resolve(parts);
        }
      };

      zipfile.readEntry();
      zipfile.on('entry', (entry: yauzl.Entry) => {
        const slideMatch = entry.fileName.match(/^ppt\/slides\/slide(\d+)\.xml$/);
        const name = entry.fileName;
        if (!slideMatch && name !== PRESENTATION && name !== RELATIONSHIPS) {
          zipfile.readEntry();
          return;
        }
        if (slideMatch && parts.slides.length >= PPTX_MAX_SLIDES) {
          // Cap reached — drain remaining entries, noting that slides were left out.
          parts.truncated = true;
          zipfile.readEntry();
          return;
        }
        zipfile.openReadStream(entry, (streamErr, readStream) => {
          if (streamErr || !readStream) {
            return finish(streamErr ?? new Error('Failed to open slide stream'));
          }

          let totalBytes = 0;
          const chunks: Buffer[] = [];

          readStream.on('data', (chunk: Buffer) => {
            totalBytes += chunk.byteLength;
            if (totalBytes > PPTX_MAX_ENTRY_SIZE) {
              readStream.destroy(
                new Error(
                  `PPTX ${name.slice(name.lastIndexOf('/') + 1)} exceeds the ${PPTX_MAX_ENTRY_SIZE / megabyte}MB decompressed limit`,
                ),
              );
              return;
            }
            chunks.push(chunk);
          });

          readStream.on('end', () => {
            const xml = Buffer.concat(chunks).toString('utf-8');
            if (slideMatch) {
              parts.slides.push({ number: Number.parseInt(slideMatch[1], 10), xml });
            } else if (name === PRESENTATION) {
              parts.presentation = xml;
            } else {
              parts.relationships = xml;
            }
            zipfile.readEntry();
          });
          readStream.on('error', (readErr: Error) => finish(readErr));
        });
      });

      zipfile.on('end', () => finish(null));
      zipfile.on('error', (zipErr: Error) => finish(zipErr));
    });
  });
}

/** Faults of a part that are read past before it is refused as no XML. */
const XML_MAX_FAULTS = 100;

interface XmlEvents {
  /** `depth` counts the elements around this one, so the root has 0. */
  open: (name: string, attributes: Record<string, string>, depth: number) => void;
  close?: (name: string) => void;
  text?: (value: string) => void;
}

/** Reads a part in one pass, so its cost grows only with its size, whatever it holds. */
function readXml(xml: string, { open, close, text }: XmlEvents): void {
  const parser = new SaxesParser();
  let depth = 0;
  let faults = 0;
  parser.on('error', (error) => {
    faults++;
    if (faults > XML_MAX_FAULTS) {
      throw error;
    }
  });
  parser.on('opentag', ({ name, attributes }) => open(name, attributes, depth++));
  parser.on('closetag', ({ name }) => {
    depth--;
    close?.(name);
  });
  if (text) {
    parser.on('text', text);
    parser.on('cdata', text);
  }
  parser.write(xml).close();
}

/**
 * Pull the visible text out of a slide XML. PPTX text lives in `<a:t>`
 * elements, grouped by `<a:p>` (paragraph). We keep paragraph boundaries so
 * the rendered slide preserves bullet/line structure, and a soft line break
 * (`<a:br>`) inside a paragraph as a newline.
 */
function extractSlideText(xml: string): { title: string; body: string[] } {
  const paragraphs: string[] = [];
  let runs: string[] | undefined;
  let inText = false;
  readXml(xml, {
    open: (name) => {
      if (name === 'a:p') {
        runs = [];
      } else if (name === 'a:br') {
        runs?.push('\n');
      }
      inText = name === 'a:t';
    },
    close: (name) => {
      inText = false;
      if (name !== 'a:p') {
        return;
      }
      const text = runs?.join('').trim();
      runs = undefined;
      if (text) {
        paragraphs.push(text);
      }
    },
    text: (value) => {
      if (inText) {
        runs?.push(value);
      }
    },
  });
  const [title = '', ...body] = paragraphs;
  return { title, body };
}

/** The name without its namespace prefix, which a writer is free to choose. */
const localName = (name: string): string => name.slice(name.indexOf(':') + 1);

/**
 * File-name numbers of the slides in the order the presentation shows them, which `p:sldIdLst`
 * gives through the relationships part. Undefined when the package does not say, as for a deck
 * without those parts or with a listed slide that has no relationship id or whose target is not
 * a `slides/slideN.xml` path: a partial order would drop that slide. A slide listed twice makes
 * the order unusable too, as every slide has one place.
 */
function slideOrder({ presentation, relationships }: PptxParts): number[] | undefined {
  if (!presentation || !relationships) {
    return undefined;
  }
  const targets = new Map<string, number>();
  readXml(relationships, {
    open: (name, { Id, Target }) => {
      const slide = Target?.match(/^(?:\/ppt\/|\.\/)?slides\/slide(\d+)\.xml$/)?.[1];
      if (localName(name) === 'Relationship' && Id && slide) {
        targets.set(Id, Number.parseInt(slide, 10));
      }
    },
  });
  /** Undefined until the list is found. Sections further down hold lists of the same name. */
  let listed: Array<number | undefined> | undefined;
  let inList = false;
  readXml(presentation, {
    open: (name, attributes, depth) => {
      if (depth === 1) {
        inList = localName(name) === 'sldIdLst';
        if (inList) {
          listed ??= [];
        }
      } else if (inList && depth === 2 && localName(name) === 'sldId') {
        /* `id` is the slide's own number; the relationship id has a prefix, usually `r:id`. */
        const key = Object.keys(attributes).find((attribute) => attribute.endsWith(':id'));
        listed?.push(key ? targets.get(attributes[key]) : undefined);
      }
    },
  });
  const order = new Set(listed?.filter((number) => number != null));
  return listed && order.size === listed.length ? [...order] : undefined;
}

/** The slides of a presentation by file-name number, each with its paragraphs of text. */
export async function readSlides(buffer: Buffer): Promise<PptxSlide[]> {
  const { slides } = await extractPptxParts(buffer);
  return slides.map(({ number, xml }) => ({ number, ...extractSlideText(xml) }));
}

/**
 * Renders a presentation as plain text: a `Slide N` line, then that slide's paragraphs, in
 * presentation order and numbered by position. A slide without text is left out.
 *
 * @throws {Error} if the deck holds more slides than `PPTX_MAX_SLIDES`.
 */
export async function pptxToText(buffer: Buffer): Promise<string> {
  const parts = await extractPptxParts(buffer);
  if (parts.truncated) {
    throw new Error(`Presentation exceeds the ${PPTX_MAX_SLIDES} slide document parser limit.`);
  }
  const xml = new Map(parts.slides.map((slide) => [slide.number, slide.xml]));
  const order = slideOrder(parts) ?? [...xml.keys()];
  const blocks: string[] = [];
  order.forEach((number, index) => {
    const { title, body } = extractSlideText(xml.get(number) ?? '');
    if (title) {
      blocks.push([`Slide ${index + 1}`, title, ...body].join('\n'));
    }
  });
  return blocks.join('\n\n');
}
