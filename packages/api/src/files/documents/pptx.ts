import yauzl from 'yauzl';
import { SaxesParser } from 'saxes';
import { megabyte } from 'librechat-data-provider';
import { UploadRefusalError } from '../upload/errors';
import { quote } from './table';

/**
 * Maximum decompressed size we'll accept from a single PPTX entry. Mirrors the
 * `ODT_MAX_DECOMPRESSED_SIZE` cap in `crud.ts` — both pptx and odt are zip
 * archives whose central directory's `uncompressedSize` cannot be trusted.
 */
const PPTX_MAX_ENTRY_SIZE = 50 * megabyte;

/** Cap on the number of slides we'll read — pathological decks bail early. The preview
 *  stops there; text extraction refuses the deck rather than drop slides unseen. */
export const PPTX_MAX_SLIDES: number = 500;

const PRESENTATION = 'ppt/presentation.xml';
const RELATIONSHIPS = 'ppt/_rels/presentation.xml.rels';

/** DrawingML, which holds the text of a slide, in its transitional and strict forms. */
const DRAWINGML = new Set([
  'http://schemas.openxmlformats.org/drawingml/2006/main',
  'http://purl.oclc.org/ooxml/drawingml/main',
]);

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
              const limitMB = PPTX_MAX_ENTRY_SIZE / megabyte;
              readStream.destroy(
                new UploadRefusalError(
                  `PPTX ${name.slice(name.lastIndexOf('/') + 1)} exceeds the ${limitMB}MB decompressed limit. Try a shorter presentation.`,
                  413,
                  {
                    code: 'DECOMPRESSION_LIMIT',
                    userMessage: 'com_error_files_presentation_decompressed_limit',
                    userMessageParams: { 0: limitMB },
                  },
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
  close?: (name: string, depth: number) => void;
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
    close?.(name, depth);
  });
  if (text) {
    parser.on('text', text);
    parser.on('cdata', text);
  }
  parser.write(xml).close();
}

interface DrawingEvents {
  /** `element` is the local name of a DrawingML element, undefined for any other. */
  open: (element?: string) => void;
  close: (element?: string) => void;
  text: (value: string) => void;
}

/**
 * `readXml` that names DrawingML elements under whichever prefix the part binds to them, `a`
 * being only the usual one. The bindings in scope are kept here: the namespace mode of the
 * parser looks a prefix up through every open element, which is quadratic on a nested part.
 */
function readDrawing(xml: string, { open, close, text }: DrawingEvents): void {
  const bound = new Map<string, string | undefined>();
  /** The bindings each open element replaced, by its depth. */
  const replaced: Array<Array<[string, string | undefined]> | undefined> = [];
  const drawing = (name: string): string | undefined => {
    const colon = name.indexOf(':');
    const uri = bound.get(name.slice(0, Math.max(colon, 0)));
    /* A part that declares no namespace for `a` still means DrawingML by it. */
    const known = uri === undefined ? name.startsWith('a:') : DRAWINGML.has(uri);
    return known ? name.slice(colon + 1) : undefined;
  };
  readXml(xml, {
    open: (name, attributes, depth) => {
      let previous: Array<[string, string | undefined]> | undefined;
      for (const key in attributes) {
        if (key === 'xmlns' || key.startsWith('xmlns:')) {
          const prefix = key.slice('xmlns:'.length);
          (previous ??= []).push([prefix, bound.get(prefix)]);
          bound.set(prefix, attributes[key]);
        }
      }
      replaced[depth] = previous;
      open(drawing(name));
    },
    close: (name, depth) => {
      const element = drawing(name);
      for (const [prefix, uri] of replaced[depth] ?? []) {
        bound.set(prefix, uri);
      }
      close(element);
    },
    text,
  });
}

/**
 * Pull the visible text out of a slide XML. PPTX text lives in DrawingML `t`
 * elements, grouped by `p` (paragraph). We keep paragraph boundaries so
 * the rendered slide preserves bullet/line structure, and a soft line break
 * (`br`) inside a paragraph as a newline. Only plain text extraction
 * groups table cells into CSV rows. The preview uses individual paragraphs.
 */
function extractSlideText(xml: string, tables = false): { title: string; body: string[] } {
  const paragraphs: string[] = [];
  let runs: string[] | undefined;
  let table: { rows: string[]; hasText: boolean } | undefined;
  let row: string[] | undefined;
  let cell: string[] | undefined;
  let lastTableEnd: number | undefined;
  let inText = false;

  // DrawingML writes a cell for every position covered by a merge. Finish
  // each once, even if a damaged row starts the next cell without closing it.
  const endCell = (): void => {
    if (cell && row && table) {
      table.hasText ||= cell.length > 0;
      row.push(quote(cell.join('\n')));
      cell = undefined;
    }
  };

  readDrawing(xml, {
    open: (element) => {
      if (tables && element === 'tbl') {
        table = { rows: [], hasText: false };
      } else if (table && element === 'tr') {
        row = [];
      } else if (row && element === 'tc') {
        endCell();
        cell = [];
      } else if (element === 'p') {
        runs = [];
      } else if (element === 'br') {
        runs?.push('\n');
      }
      inText = element === 't';
    },
    close: (element) => {
      inText = false;
      if (element === 'p') {
        const text = runs?.join('').trim();
        runs = undefined;
        if (text) {
          (cell ?? paragraphs).push(text);
        }
      } else if (element === 'tc') {
        endCell();
      } else if (element === 'tr' && row && table) {
        table.rows.push(row.join(','));
        row = undefined;
      } else if (element === 'tbl' && table) {
        if (table.hasText) {
          if (lastTableEnd === paragraphs.length) {
            paragraphs.push('');
          }
          paragraphs.push(table.rows.join('\n'));
          lastTableEnd = paragraphs.length;
        }
        table = undefined;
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
    throw new UploadRefusalError(
      `Presentation exceeds the ${PPTX_MAX_SLIDES} slide document parser limit. Try a shorter presentation.`,
      413,
      {
        code: 'STRUCTURE_LIMIT',
        userMessage: 'com_error_files_presentation_slide_limit',
        userMessageParams: { 0: PPTX_MAX_SLIDES },
      },
    );
  }
  const xml = new Map(parts.slides.map((slide) => [slide.number, slide.xml]));
  const order = slideOrder(parts) ?? [...xml.keys()];
  const blocks: string[] = [];
  order.forEach((number, index) => {
    const { title, body } = extractSlideText(xml.get(number) ?? '', true);
    if (title) {
      blocks.push([`Slide ${index + 1}`, title, ...body].join('\n'));
    }
  });
  return blocks.join('\n\n');
}
