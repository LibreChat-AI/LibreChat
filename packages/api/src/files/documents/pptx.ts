import yauzl from 'yauzl';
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

/**
 * Pull the visible text out of a slide XML. PPTX text lives in `<a:t>`
 * elements, grouped by `<a:p>` (paragraph). We keep paragraph boundaries so
 * the rendered slide preserves bullet/line structure, and a soft line break
 * (`<a:br>`) inside a paragraph as a newline.
 *
 * Pure regex (no DOMParser available in Node by default; the markup is
 * tightly defined by the OOXML spec, so regex is robust enough for the text-
 * only preview).
 */
function extractSlideText(xml: string): { title: string; body: string[] } {
  const paragraphs: string[] = [];
  const paragraphMatches = xml.matchAll(/<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g);
  for (const match of paragraphMatches) {
    const innerXml = match[1];
    const runs: string[] = [];
    const runMatches = innerXml.matchAll(/<a:t\b[^>]*>([\s\S]*?)<\/a:t>|<a:br\b[^>]*>/g);
    for (const run of runMatches) {
      runs.push(run[1] == null ? '\n' : decodeXmlEntities(run[1]));
    }
    const text = runs.join('').trim();
    if (text.length > 0) {
      paragraphs.push(text);
    }
  }
  const title = paragraphs[0] ?? '';
  const body = paragraphs.slice(1);
  return { title, body };
}

const XML_ENTITIES: Record<string, string> = {
  '&lt;': '<',
  '&gt;': '>',
  '&amp;': '&',
  '&quot;': '"',
  '&apos;': "'",
};
function decodeXmlEntities(input: string): string {
  return input.replace(/&(?:lt|gt|amp|quot|apos|#\d+|#x[\da-f]+);/gi, (m) => {
    if (m[1] !== '#') {
      return XML_ENTITIES[m] ?? m;
    }
    const hex = m[2] === 'x' || m[2] === 'X';
    const code = Number.parseInt(m.slice(hex ? 3 : 2, -1), hex ? 16 : 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
  });
}

/** An XML attribute's value, in either quote style and with any spacing around the `=`. */
function readAttribute(tag: string, name: string): string | undefined {
  return tag.match(new RegExp(`\\s${name}\\s*=\\s*(["'])(.*?)\\1`))?.[2];
}

/**
 * File-name numbers of the slides in the order the presentation shows them, which `p:sldIdLst`
 * gives through the relationships part. Undefined when the package does not say, as for a deck
 * without those parts or with a listed slide that has no readable id or whose target is not a
 * `slides/slideN.xml` path: a partial order would drop that slide.
 */
function slideOrder({ presentation, relationships }: PptxParts): number[] | undefined {
  if (!presentation || !relationships) {
    return undefined;
  }
  const targets = new Map<string, number>();
  for (const [tag] of relationships.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = readAttribute(tag, 'Id');
    const target = readAttribute(tag, 'Target');
    const slide = target?.match(/^(?:\/ppt\/|\.\/)?slides\/slide(\d+)\.xml$/)?.[1];
    if (id && slide) {
      targets.set(id, Number.parseInt(slide, 10));
    }
  }
  const list = presentation.match(/<p:sldIdLst\b[^>]*(?:\/>|>([\s\S]*?)<\/p:sldIdLst>)/);
  if (!list) {
    return undefined;
  }
  const order: number[] = [];
  for (const [tag] of (list[1] ?? '').matchAll(/<p:sldId\b[^>]*>/g)) {
    const number = targets.get(readAttribute(tag, 'r:id') ?? '');
    if (number == null) {
      return undefined;
    }
    order.push(number);
  }
  return order;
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
  const order = slideOrder(parts) ?? parts.slides.map((slide) => slide.number);
  const blocks: string[] = [];
  order.forEach((number, index) => {
    const { title, body } = extractSlideText(xml.get(number) ?? '');
    if (title) {
      blocks.push([`Slide ${index + 1}`, title, ...body].join('\n'));
    }
  });
  return blocks.join('\n\n');
}
