import { z } from 'zod';
import { createHash } from 'node:crypto';
import type { Annotation, ModelContent } from './types';

const index = z.number().int().nonnegative().safe();
const range = { start_index: index, end_index: index };
const annotationSchema: z.ZodType<Annotation> = z.discriminatedUnion('type', [
  z.object({ type: z.literal('url_citation'), url: z.string(), title: z.string(), ...range }),
  z.object({ type: z.literal('file_citation'), file_id: z.string(), filename: z.string(), index }),
  z.object({
    type: z.literal('container_file_citation'),
    container_id: z.string(),
    file_id: z.string(),
    filename: z.string(),
    ...range,
  }),
  z.object({ type: z.literal('file_path'), file_id: z.string(), index }),
]);

/** LangChain normalizes raw provider annotations into citation blocks, using camel-case offsets. */
function wireAnnotation(value: unknown): Annotation | undefined {
  if (value == null || typeof value !== 'object') return;
  const part = value as Record<string, unknown>;
  const wire =
    part.type === 'citation'
      ? {
          type: part.source,
          url: part.url,
          title: part.title,
          filename: part.title,
          start_index: part.startIndex,
          end_index: part.endIndex,
          index: part.startIndex,
          file_id: part.file_id,
          container_id: part.container_id,
        }
      : value;
  const result = annotationSchema.safeParse(wire);
  if (result.success) return result.data;
}

/** A provider annotation indexes its own text block, including when it arrives in a later empty-text delta. */
export class ResponseTextBlocks {
  private readonly steps = new Map<string, Map<number, number>>();
  private nextIndex = 0;

  finishModelTurn(): void {
    // Named steps can still receive a delayed annotation for an earlier text block.
    this.steps.delete('');
  }

  clear(): void {
    this.steps.clear();
    this.nextIndex = 0;
  }

  read(
    data: unknown,
    accept: (contentIndex: number, text: string, annotations: Annotation[]) => void,
  ): void {
    const event = data as { id?: string; delta?: { content?: unknown } } | null;
    const parts = event?.delta?.content;
    if (!Array.isArray(parts)) return;
    const step = typeof event?.id === 'string' ? event.id : '';
    for (const [ordinal, part] of parts.entries()) {
      if (part?.type !== 'text' || typeof part.text !== 'string') continue;
      const annotations: Annotation[] = [];
      if (Array.isArray(part.annotations)) {
        for (const raw of part.annotations) {
          const annotation = wireAnnotation(raw);
          if (annotation) annotations.push(annotation);
        }
      }
      if (!part.text && annotations.length === 0) continue;
      let blocks = this.steps.get(step);
      if (!blocks) this.steps.set(step, (blocks = new Map()));
      const sourceIndex = Number.isSafeInteger(part.index) ? part.index : ordinal;
      let contentIndex = blocks.get(sourceIndex);
      if (contentIndex == null) {
        contentIndex = this.nextIndex++;
        blocks.set(sourceIndex, contentIndex);
      }
      accept(contentIndex, part.text, annotations);
    }
  }
}

/** Bind persisted offsets to the canonical text so editing a saved message invalidates its citations. */
export interface CitationReceipt {
  part: number;
  textHash: string;
  annotations: Annotation[];
}
const citationReceipt: z.ZodType<CitationReceipt> = z.object({
  part: index,
  textHash: z.string(),
  annotations: z.array(annotationSchema),
});

function responseTextHash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function describeTextParts(content: ModelContent[]): {
  textParts: number;
  citations?: CitationReceipt[];
} {
  let textParts = 0;
  const citations: CitationReceipt[] = [];
  for (const part of content) {
    if (part.type !== 'output_text') continue;
    if (part.annotations.length) {
      const annotations = part.annotations.flatMap((value) => {
        const parsed = annotationSchema.safeParse(value);
        return parsed.success ? [parsed.data] : [];
      });
      if (annotations.length)
        citations.push({ part: textParts, textHash: responseTextHash(part.text), annotations });
    }
    textParts++;
  }
  return { textParts, ...(citations.length ? { citations } : {}) };
}

/** Read the same output-text ordinals used by the receipt writer, including in mixed content. */
export function restoreTextCitations(content: ModelContent[], receipts: unknown): void {
  if (!Array.isArray(receipts) || receipts.length === 0) return;
  const texts = content.filter((part) => part.type === 'output_text');
  if (receipts.length > texts.length) return;
  const seen = new Set<number>();
  for (const receipt of receipts) {
    const part = receipt?.part;
    if (!Number.isSafeInteger(part) || part < 0 || part >= texts.length || seen.has(part)) continue;
    seen.add(part);
    const text = texts[part];
    if (typeof receipt.textHash !== 'string' || receipt.textHash !== responseTextHash(text.text))
      continue;
    const parsed = citationReceipt.safeParse(receipt);
    if (parsed.success) text.annotations = parsed.data.annotations;
  }
}
