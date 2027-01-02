import { z } from 'zod';
import { isIP } from 'node:net';
import { createHash } from 'node:crypto';
import { gfm } from 'micromark-extension-gfm';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { channelStorageConfigSchema } from 'librechat-data-provider';
import type {
  ChannelArtifact,
  ChannelRunView,
  ChannelRunUsage,
  ChannelRunFailureCode,
  ChannelRunIncomplete,
  ChannelRunSummary,
  ChannelDeliveryPart,
  ChannelDeliveryPlan,
  ResponseAccounting,
} from 'librechat-data-provider';
import type { Nodes, Root, Definition } from 'mdast';
import type { Component, DataComponent } from './presentation';
import {
  richSlackBlockSchema,
  isBrokenPresentation,
  parsePresentation,
  presentComponent,
  richBlockCount,
  viewStart,
  withoutOpenPresentation,
} from './presentation';
import { PREVIEW_MAX_CHARS } from './preview';
import { safePrivateURL } from './identity';
import { splitVisuals } from './visual';

export const rendererVersion = 'slack-structured-v1';
export const presentationFormat = 'slack-blocks-v1';
export const artifactFailureNotice =
  'One or more attachments could not be confirmed. The answer is preserved; uncertain uploads will not be duplicated automatically.';
const chunkLimit = 39_000;
const presentationLimit = 64_000;
function withinCharacters(value: string, limit: number): boolean {
  let count = 0;
  for (let index = 0; index < value.length; index++) {
    if (++count > limit) {
      return false;
    }
    if ((value.codePointAt(index) ?? 0) > 0xffff) {
      index++;
    }
  }
  return true;
}

const boundedText = (limit: number, empty = false) =>
  z.string().refine((value) => (empty || value.length > 0) && withinCharacters(value, limit));
const text = <T extends string>(type: T, limit: number) =>
  z.strictObject({ type: z.literal(type), text: boundedText(limit) });
const feedbackButton = z.strictObject({
  text: text('plain_text', 75),
  value: z.enum(['+1', '-1']),
  accessibility_label: boundedText(75),
});
const blockSchema = z.union([
  z.strictObject({ type: z.literal('markdown'), text: boundedText(12_000) }),
  z.strictObject({
    type: z.literal('section'),
    text: z.union([text('mrkdwn', 3000), text('plain_text', 3000)]),
    expand: z.boolean().optional(),
  }),
  z.strictObject({ type: z.literal('header'), text: text('plain_text', 150) }),
  z.strictObject({ type: z.literal('divider') }),
  z.strictObject({
    type: z.literal('context'),
    elements: z
      .array(z.union([text('mrkdwn', 3000), text('plain_text', 2000)]))
      .min(1)
      .max(10),
  }),
  z.strictObject({
    type: z.literal('rich_text'),
    elements: z
      .array(
        z.strictObject({
          type: z.literal('rich_text_preformatted'),
          elements: z.array(text('text', 3000)).length(1),
        }),
      )
      .length(1),
  }),
  z.strictObject({
    type: z.literal('table'),
    rows: z
      .array(
        z
          .array(z.strictObject({ type: z.literal('raw_text'), text: boundedText(3000, true) }))
          .min(1)
          .max(20),
      )
      .min(1)
      .max(20)
      .refine((rows) => rows.every((row) => row.length === rows[0].length)),
  }),
  z.strictObject({
    type: z.literal('context_actions'),
    elements: z
      .array(
        z.strictObject({
          type: z.literal('feedback_buttons'),
          action_id: z.literal('channel_feedback'),
          positive_button: feedbackButton.refine((button) => button.value === '+1'),
          negative_button: feedbackButton.refine((button) => button.value === '-1'),
        }),
      )
      .length(1),
  }),
  z.strictObject({
    type: z.literal('actions'),
    elements: z
      .array(
        z.strictObject({
          type: z.literal('button'),
          text: text('plain_text', 75),
          action_id: z.literal('channel_run_retry'),
          value: boundedText(1024),
        }),
      )
      .length(1),
  }),
  richSlackBlockSchema,
]);
const blocksSchema = z
  .array(blockSchema)
  .min(1)
  .max(40)
  .refine(
    (blocks) =>
      blocks.reduce((sum, block) => {
        const rich = richSlackBlockSchema.safeParse(block);
        return sum + (rich.success ? richBlockCount(rich.data) : 1);
      }, 0) <= 40,
  );
export type SlackBlock = z.infer<typeof blockSchema>;
export interface SlackMessage {
  text: string;
  blocks?: SlackBlock[];
}

/** Semantic text is construction state, never part of a durable or SDK message. */
interface RenderedMessage extends SlackMessage {
  plain: string;
  /** Stands in for a formatted view that could not be shown. */
  degraded?: boolean;
  /** A formatted view, shown as one only if its blocks are still part of the finished plan. */
  view?: boolean;
}

/** Every presentation path uses the same block and serialized-payload boundary. */
function presentationFor(message: SlackMessage): ChannelDeliveryPart['presentation'] {
  const blocks = blocksSchema.safeParse(message.blocks);
  if (!blocks.success) return undefined;
  const payload = JSON.stringify(blocks.data);
  if (Buffer.byteLength(payload) > presentationLimit) return undefined;
  return { format: presentationFormat, payload };
}

export function supportedRenderer(version: string): boolean {
  return version === rendererVersion;
}

export function durableSlackMessage(part: ChannelDeliveryPart, renderer: string): SlackMessage {
  if (!supportedRenderer(renderer)) throw new Error('Unsupported renderer');
  if (!part.presentation) return { text: part.text };
  if (
    part.presentation.format !== presentationFormat ||
    Buffer.byteLength(part.presentation.payload) > presentationLimit
  )
    throw new Error('Unsupported durable presentation');
  try {
    return { text: part.text, blocks: blocksSchema.parse(JSON.parse(part.presentation.payload)) };
  } catch {
    throw new Error('Invalid persisted Slack blocks');
  }
}

export function escapeSlackText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function displayUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return (
      ['http:', 'https:'].includes(url.protocol) &&
      !!url.hostname &&
      !url.username &&
      !url.password &&
      !/[<>|\s]/.test(raw)
    );
  } catch {
    return false;
  }
}

interface InlineDocument {
  text: string;
  plain: string;
  spans: { start: number; end: number }[];
  replacements: { start: number; end: number; plain: string }[];
}

interface MarkdownDocument {
  source: string;
  root: Root;
  definitions: Map<string, Definition>;
  sourcePositions: boolean;
}

function bounds(node: Nodes): [number, number] {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined) throw new Error('Missing Markdown position');
  return [start, end];
}

function parseMarkdown(source: string): MarkdownDocument {
  const root = fromMarkdown(source, {
    // Slack renders no HTML; keep HTML-looking mentions as text, not opaque HTML blocks.
    extensions: [gfm(), { disable: { null: ['htmlFlow', 'htmlText'] } }],
    mdastExtensions: [gfmFromMarkdown()],
  });
  const definitions = new Map<string, Definition>();
  let sourcePositions = true;
  const pending: Nodes[] = [root];
  while (pending.length) {
    const node = pending.pop()!;
    if (node.position?.start.offset == null || node.position.end.offset == null)
      sourcePositions = false;
    if (node.type === 'definition' && !definitions.has(node.identifier))
      definitions.set(node.identifier, node);
    if ('children' in node)
      for (let index = node.children.length - 1; index >= 0; index--)
        pending.push(node.children[index]);
  }
  return { source, root, definitions, sourcePositions };
}

function labelText(node: Nodes): string {
  let text = '';
  const pending: Nodes[] = [node];
  while (pending.length) {
    const child = pending.pop()!;
    if ('children' in child) {
      for (let index = child.children.length - 1; index >= 0; index--)
        pending.push(child.children[index]);
    } else if ('value' in child) text += child.value;
    else if ('alt' in child) text += child.alt ?? '';
    else if (child.type === 'break') text += '\n';
  }
  return text;
}

/** Slack's mrkdwn has no lists, so a `-`, `*` or `+` marker would be shown as typed. */
function bullet(marker: string, node: Nodes): string {
  const nested = (node.position?.start.column ?? 1) > 1;
  return marker.replace(/^[-*+](?=\s)/, nested ? '◦' : '•');
}

/** Parse once; the AST owns grammar and emitted links/code never reenter a formatter. */
function inlineDocument(document: MarkdownDocument, initial: Nodes, wire = true): InlineDocument {
  const output: InlineDocument = { text: '', plain: '', spans: [], replacements: [] };
  type Task =
    | { node: Nodes }
    | { text: string; plain: string; atomic?: boolean }
    | { end: { start: number; end: number } };
  const pending: Task[] = [{ node: initial }];
  const raw = (node: Nodes) => document.source.slice(...bounds(node));
  const literal = (value: string): Task => ({
    text: wire ? escapeSlackText(value) : value,
    plain: value,
  });
  while (pending.length) {
    const task = pending.pop()!;
    if ('end' in task) {
      task.end.end = output.text.length;
      continue;
    }
    if ('text' in task) {
      const start = output.text.length;
      output.text += task.text;
      output.plain += task.plain;
      const end = output.text.length;
      if (task.atomic) output.spans.push({ start, end });
      if (task.plain !== decodeSlackText(task.text))
        output.replacements.push({ start, end, plain: task.plain });
      continue;
    }
    const node = task.node;
    if (
      node.type === 'link' ||
      node.type === 'image' ||
      node.type === 'linkReference' ||
      node.type === 'imageReference'
    ) {
      const target = 'url' in node ? node : document.definitions.get(node.identifier);
      const label = labelText(node);
      const url = target?.url;
      if (url && displayUrl(url)) {
        pending.push({
          text: wire
            ? '<' +
              escapeSlackText(url) +
              (label === url ? '' : '|' + escapeSlackText(label || url)) +
              '>'
            : raw(node),
          plain: label && label !== url ? label + ' (' + url + ')' : url,
          atomic: true,
        });
      } else {
        // An unsafe autolink's label can itself contain credentials.
        pending.push(literal(url && label === url ? 'Link unavailable' : label));
      }
      continue;
    }
    if (node.type === 'definition') {
      if (!wire && displayUrl(node.url)) pending.push(literal(raw(node)));
      continue;
    }
    if (node.type === 'code' || node.type === 'inlineCode') {
      pending.push({
        text: wire ? escapeSlackText(raw(node)) : raw(node),
        plain: node.value,
        atomic: true,
      });
      continue;
    }
    if (node.type === 'text') {
      pending.push(wire ? literal(node.value) : literal(raw(node)));
      continue;
    }
    if (!('children' in node)) {
      pending.push(literal(node.type === 'break' && wire ? '\n' : raw(node)));
      continue;
    }
    const style = wire
      ? (
          { strong: '*', emphasis: '_', delete: '~', heading: '*' } as Partial<
            Record<Nodes['type'], string>
          >
        )[node.type]
      : undefined;
    const children = node.children;
    const tasks: Task[] = [];
    if (style) tasks.push({ text: style, plain: '' });
    if (
      children.some(
        (child) => child.position?.start.offset == null || child.position.end.offset == null,
      )
    ) {
      // Synthetic GFM children still pass through link/code sanitization; raw source
      // reconstruction here would bypass validation of positioned siblings too.
      for (const child of children) tasks.push({ node: child });
    } else {
      const [start, end] = bounds(node);
      let cursor = style && children.length ? bounds(children[0])[0] : start;
      for (const child of children) {
        const [childStart, childEnd] = bounds(child);
        if (cursor < childStart) {
          const gap = document.source.slice(cursor, childStart);
          tasks.push(literal(wire && node.type === 'listItem' ? bullet(gap, node) : gap));
        }
        tasks.push({ node: child });
        cursor = childEnd;
      }
      if (!style && cursor < end) tasks.push(literal(document.source.slice(cursor, end)));
    }
    if (style) {
      const span = { start: output.text.length, end: 0 };
      output.spans.push(span);
      tasks.push({ text: style, plain: '' }, { end: span });
    }
    for (let index = tasks.length - 1; index >= 0; index--) pending.push(tasks[index]);
  }
  return output;
}

function decodeSlackText(value: string): string {
  return value.replace(/&(amp|lt|gt);/g, (_match, entity: string) => {
    if (entity === 'amp') return '&';
    if (entity === 'lt') return '<';
    return '>';
  });
}

function plainSlice(document: InlineDocument, start: number, end: number): string {
  let plain = '';
  let cursor = start;
  for (const replacement of document.replacements) {
    if (replacement.end <= start) continue;
    if (replacement.start >= end) break;
    plain += decodeSlackText(document.text.slice(cursor, replacement.start)) + replacement.plain;
    cursor = replacement.end;
  }
  return plain + decodeSlackText(document.text.slice(cursor, end));
}

export function safeMrkdwn(value: string): string {
  const document = parseMarkdown(value);
  return inlineDocument(document, document.root).text;
}

/** Byte limits are stricter than Slack's character limits and never split a code point. */
export function chunkText(value: string, limit: number): string[] {
  if (!Number.isInteger(limit) || limit < 4) {
    throw new Error('Invalid chunk limit');
  }
  const chunks: string[] = [];
  let remaining = Buffer.from(value);
  while (remaining.length > limit) {
    let boundary = remaining.subarray(0, limit + 1).lastIndexOf(10);
    if (boundary <= 0) {
      boundary = limit;
      while ((remaining[boundary] & 0xc0) === 0x80) {
        boundary--;
      }
    }
    chunks.push(remaining.subarray(0, boundary).toString());
    remaining = remaining.subarray(boundary + (remaining[boundary] === 10 ? 1 : 0));
  }
  if (remaining.length || !chunks.length) {
    chunks.push(remaining.toString());
  }
  return chunks;
}

/** Recognize wire-format atoms before enforcing Slack's per-section byte limit. */
function mrkdwnChunks(document: InlineDocument, limit: number): string[] | null {
  const value = document.text;
  const protectedEnds = new Map(document.spans.map((span) => [span.start, span.end]));
  const chunks: string[] = [];
  let chunk = '';
  let bytes = 0;
  let cursor = 0;
  const addText = (text: string) => {
    for (const character of text) {
      const size = Buffer.byteLength(character);
      if (bytes + size > limit) {
        chunks.push(chunk);
        chunk = '';
        bytes = 0;
      }
      chunk += character;
      bytes += size;
    }
  };
  for (let index = 0; index < value.length; ) {
    let end = protectedEnds.get(index);
    if (end === undefined && value[index] === '&') {
      if (value.startsWith('&amp;', index)) end = index + 5;
      else if (value.startsWith('&lt;', index) || value.startsWith('&gt;', index)) end = index + 4;
    }
    if (end === undefined) {
      index++;
      continue;
    }
    const atom = value.slice(index, end);
    const size = Buffer.byteLength(atom);
    if (size > limit) return null;
    addText(value.slice(cursor, index));
    if (bytes + size > limit) {
      chunks.push(chunk);
      chunk = '';
      bytes = 0;
    }
    chunk += atom;
    bytes += size;
    cursor = end;
    index = end;
  }
  addText(value.slice(cursor));
  if (chunk || !chunks.length) chunks.push(chunk);
  return chunks;
}

/** Escape before packing so entity expansion also obeys the wire byte budget. */
function plainChunks(value: string, limit: number): string[] {
  return (
    mrkdwnChunks(
      { text: escapeSlackText(value), plain: value, spans: [], replacements: [] },
      limit,
    ) ?? []
  ).map(decodeSlackText);
}

function plainMessage(value: string): RenderedMessage {
  return {
    text: escapeSlackText(value),
    plain: value,
    blocks: plainChunks(value, 2800).map((chunk) => ({
      type: 'section',
      text: { type: 'plain_text', text: chunk },
    })),
  };
}

export function renderSlackDocument(markdown: string): RenderedMessage[] {
  const document = parseMarkdown(markdown);
  const parts: RenderedMessage[] = [];
  let current: RenderedMessage = { text: '', plain: '', blocks: [] };
  const flush = () => {
    if (current.text || current.blocks?.length) {
      parts.push(current);
      current = { text: '', plain: '', blocks: [] };
    }
  };
  const add = (fallback: string, block: SlackBlock, plain: string) => {
    if (
      (current.blocks?.length ?? 0) >= 40 ||
      Buffer.byteLength(current.text + fallback) + 2 > chunkLimit
    )
      flush();
    const separator = current.text ? '\n\n' : '';
    current.text += separator + fallback;
    current.plain += separator + plain;
    current.blocks?.push(block);
  };
  const prose = (node: Nodes) => {
    const inline = inlineDocument(document, node);
    const formatted = mrkdwnChunks(inline, 2800);
    if (!formatted) {
      for (const chunk of plainChunks(inline.plain, 2800)) {
        if (chunk.trim())
          add(
            escapeSlackText(chunk),
            {
              type: 'section',
              text: { type: 'plain_text', text: chunk },
            },
            chunk,
          );
      }
      return;
    }
    let offset = 0;
    for (const chunk of formatted) {
      if (chunk.trim())
        add(
          chunk,
          {
            type: 'section',
            text: { type: 'mrkdwn', text: chunk },
            expand: true,
          },
          plainSlice(inline, offset, offset + chunk.length),
        );
      offset += chunk.length;
    }
  };
  for (const node of document.root.children) {
    if (node.type === 'definition') continue;
    if (node.type === 'code') {
      for (const chunk of plainChunks(node.value, 2700)) {
        if (!chunk)
          add(
            '```\n\n```',
            {
              type: 'section',
              text: { type: 'mrkdwn', text: '```\n\n```' },
            },
            '',
          );
        else
          add(
            '```\n' + escapeSlackText(chunk) + '\n```',
            {
              type: 'rich_text',
              elements: [
                { type: 'rich_text_preformatted', elements: [{ type: 'text', text: chunk }] },
              ],
            },
            chunk,
          );
      }
      continue;
    }
    if (node.type === 'table') {
      const rows = node.children.map((row) =>
        row.children.map((cell) => ({
          type: 'raw_text',
          text: inlineDocument(document, cell).plain,
        })),
      );
      const inline = inlineDocument(document, node);
      const block = blockSchema.safeParse({ type: 'table', rows });
      if (block.success && Buffer.byteLength(inline.text) <= 2800) {
        flush();
        add(inline.text, block.data, inline.plain);
        flush();
      } else prose(node);
      continue;
    }
    if (node.type === 'thematicBreak') {
      add('────────', { type: 'divider' }, '────────');
      continue;
    }
    if (node.type === 'heading') {
      const inline = inlineDocument(document, node);
      if (
        inline.plain &&
        withinCharacters(inline.plain, 150) &&
        Buffer.byteLength(inline.text) <= 2800
      ) {
        add(
          inline.text,
          { type: 'header', text: { type: 'plain_text', text: inline.plain } },
          inline.plain,
        );
        continue;
      }
    }
    prose(node);
  }
  flush();
  return parts.length
    ? parts
    : [
        {
          text: '_(the agent returned an empty reply)_',
          plain: '(the agent returned an empty reply)',
        },
      ];
}

export function renderAgentAnswer(value: string): RenderedMessage[] {
  if (!value.trim() || !withinCharacters(value, 12_000) || /<[@!#]/.test(value)) {
    return renderSlackDocument(value);
  }
  const document = parseMarkdown(value);
  // Native Markdown preserves source syntax, which synthetic GFM nodes cannot provide.
  if (!document.sourcePositions) return renderSlackDocument(value);
  const fallback = inlineDocument(document, document.root);
  if (Buffer.byteLength(fallback.text) > chunkLimit) return renderSlackDocument(value);
  const native = inlineDocument(document, document.root, false).text;
  if (!withinCharacters(native, 12000)) return renderSlackDocument(value);
  return [
    { text: fallback.text, plain: fallback.plain, blocks: [{ type: 'markdown', text: native }] },
  ];
}

/** Slack shows five rows at a time. The last values of a visual are often the ones that matter. */
const VISUAL_ROWS = 25;

function renderVisual(component: DataComponent): RenderedMessage[] {
  const messages = renderComponent(component);
  const block = messages[0].blocks?.[0];
  if (block?.type === 'data_table') block.page_size = VISUAL_ROWS;
  return messages;
}

function renderComponent(component: Component): RenderedMessage[] {
  const rendered = presentComponent(component);
  const message = {
    text: escapeSlackText(rendered.plain),
    plain: rendered.plain,
    blocks: [rendered.block],
    view: true,
  };
  // Oversized nested layouts, JSON escaping and multibyte text all share the durable boundary.
  // Keep every datum in the text renderer when a component cannot fit in one rich message.
  if (Buffer.byteLength(message.text) <= chunkLimit && presentationFor(message)) return [message];
  return plainChunks(rendered.plain, chunkLimit)
    .filter(Boolean)
    .map((chunk) => ({ ...plainMessage(chunk), degraded: true }));
}

/** Render explicit semantic output independently of the native Agent session feature. */
export function renderRichAnswer(value: string, native = false, notice = ''): RenderedMessage[] {
  const parsed = parsePresentation(value);
  const prose = native ? renderAgentAnswer : renderSlackDocument;
  /** Text and the visuals in it, in the order they were written, and what is said at the end. */
  const written = (source: string, end = ''): RenderedMessage[] => {
    const parts = splitVisuals(source);
    const last = parts[parts.length - 1];
    if (typeof last === 'string') parts[parts.length - 1] = last + end;
    else if (end) parts.push(end.trim());
    return parts.flatMap((part) => (typeof part === 'string' ? prose(part) : renderVisual(part)));
  };
  if (!parsed) {
    const messages = written(value, notice);
    if (messages.length === 0) return prose('');
    messages[0].degraded ||= isBrokenPresentation(value);
    return messages;
  }
  const messages = parsed.text.trim() ? written(parsed.text) : [];
  messages.push(...parsed.presentation.blocks.flatMap(renderComponent));
  if (notice) messages.push(...prose(notice.trim()));
  return messages;
}

const decimal = /^(0|[1-9][0-9]{0,63})(\.[0-9]{1,18})?$/;
const model = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const validAmount = (value?: string): value is string =>
  typeof value === 'string' && value.length <= 64 && decimal.test(value);
const validBasis = (basis?: string): boolean =>
  basis === 'application_billing' || basis === 'provider_reported';

export function accountingPriceDescription(accounting?: ResponseAccounting): string {
  if (
    accounting?.status === 'available' &&
    accounting.currency === 'USD' &&
    accounting.coverage === 'complete' &&
    accounting.reason === 'priced' &&
    validAmount(accounting.amount) &&
    validBasis(accounting.basis)
  ) {
    return `$${accounting.amount}`;
  }
  return 'Cost unavailable';
}

function accountingDescription(accounting?: ResponseAccounting): string {
  const labels = new Set<string>();
  for (const call of accounting?.calls ?? []) {
    if (
      !['provider_reported', 'runtime_reported'].includes(call.modelSource) ||
      !call.model ||
      !model.test(call.model)
    ) {
      continue;
    }
    labels.add(
      (call.provider && model.test(call.provider) ? call.provider + '/' : '') + call.model,
    );
    if (labels.size === 4) {
      break;
    }
  }
  return (
    accountingPriceDescription(accounting) + (labels.size ? ' · ' + [...labels].join(', ') : '')
  );
}

function validUsage(
  usage?: Pick<ChannelRunUsage, 'inputTokens' | 'outputTokens' | 'totalTokens'>,
): boolean {
  return (
    !!usage &&
    [usage.inputTokens, usage.outputTokens, usage.totalTokens].every(
      (value) => Number.isSafeInteger(value) && value >= 0,
    ) &&
    usage.totalTokens - usage.inputTokens === usage.outputTokens
  );
}

function validSummary(
  summary: ChannelRunSummary | undefined,
  sequence: number,
): summary is ChannelRunSummary {
  return (
    !!summary &&
    summary.version === 1 &&
    summary.scope === 'actor_lane' &&
    summary.includesCurrent &&
    Number.isSafeInteger(sequence) &&
    sequence > 0 &&
    summary.throughSequence === sequence &&
    summary.expectedRuns === sequence &&
    summary.priorRuns >= 0 &&
    summary.observedRuns > 0 &&
    summary.observedRuns <= sequence &&
    Number.isSafeInteger(summary.observedRuns) &&
    summary.observedRuns - 1 === summary.priorRuns
  );
}

function validCoverage(coverage: string, covered: number, summary: ChannelRunSummary): boolean {
  return (
    Number.isSafeInteger(covered) &&
    covered >= 0 &&
    covered <= summary.observedRuns &&
    ((coverage === 'complete' && covered === summary.expectedRuns) ||
      (coverage === 'partial' && covered > 0 && covered < summary.expectedRuns) ||
      (coverage === 'unavailable' && covered === 0))
  );
}

export function safeSummarySessionURL(raw: string): boolean {
  try {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    return (
      raw.length <= 2048 &&
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      !/[<>|\s]/.test(raw) &&
      !!host &&
      !isIP(host.replace(/^\[|\]$/g, '')) &&
      host.includes('.') &&
      !/\.(localhost|local|localdomain|internal|lan|home|test|invalid|example)$/.test(host)
    );
  } catch {
    return false;
  }
}

export function safeConversationURL(raw: string): boolean {
  if (raw.length > 2048 || /[<>|\s\p{Cc}\p{Cf}]/u.test(raw)) return false;
  try {
    const url = new URL(raw);
    return (
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      /\/c\/[^/?#]+$/.test(url.pathname) &&
      (url.protocol === 'https:' ||
        (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
    );
  } catch {
    return false;
  }
}

function shortRunId(id: string): string {
  return model.test(id) && !/[/:]/.test(id)
    ? id.slice(0, 8)
    : createHash('sha256').update(id).digest('hex').slice(0, 8);
}

function threadDetails(run: ChannelRunView): string[] {
  const summary = run.snapshot?.summary;
  if (!validSummary(summary, run.sequence)) {
    return ['Your thread: totals unavailable'];
  }
  const parts = [`Your thread · ${summary.expectedRuns} runs`];
  const cost = summary.costUSD;
  let price = 'cost unavailable';
  if (validCoverage(cost.coverage, cost.coveredRuns, summary) && validBasis(cost.basis)) {
    if (cost.coverage === 'complete' && validAmount(cost.value)) {
      price = `$${cost.value}`;
    } else if (cost.coverage === 'partial' && validAmount(cost.knownValue)) {
      price = `at least $${cost.knownValue} (${cost.coveredRuns} of ${summary.expectedRuns} runs priced)`;
    }
  }
  parts.push(price);
  const elapsed = summary.elapsedMs;
  if (
    validCoverage(elapsed.coverage, elapsed.coveredRuns, summary) &&
    elapsed.coverage === 'complete' &&
    Number.isFinite(elapsed.value) &&
    (elapsed.value ?? -1) >= 0
  ) {
    parts.push(`${((elapsed.value ?? 0) / 1000).toFixed(1)}s processing`);
  } else if (
    validCoverage(elapsed.coverage, elapsed.coveredRuns, summary) &&
    elapsed.coverage === 'partial' &&
    Number.isFinite(elapsed.knownValue) &&
    (elapsed.knownValue ?? -1) >= 0
  ) {
    parts.push(
      `at least ${((elapsed.knownValue ?? 0) / 1000).toFixed(1)}s processing (${elapsed.coveredRuns} of ${summary.expectedRuns} runs timed)`,
    );
  } else {
    parts.push('time unavailable');
  }
  const tokens = summary.tokens;
  if (
    validCoverage(tokens.coverage, tokens.coveredRuns, summary) &&
    tokens.coverage === 'complete' &&
    validUsage(tokens.value)
  ) {
    parts.push(`${tokens.value?.totalTokens} tokens`);
  } else if (
    validCoverage(tokens.coverage, tokens.coveredRuns, summary) &&
    tokens.coverage === 'partial' &&
    validUsage(tokens.knownValue)
  ) {
    parts.push(
      `at least ${tokens.knownValue?.totalTokens} tokens (${tokens.coveredRuns} of ${summary.expectedRuns} runs counted)`,
    );
  } else {
    parts.push('tokens unavailable');
  }
  return parts;
}

function appendFooter(parts: RenderedMessage[], run: ChannelRunView): void {
  const snapshot = run.snapshot;
  if (!snapshot) {
    throw new Error('Missing run snapshot');
  }
  const id = shortRunId(run.runId);
  const elapsed =
    Number.isFinite(snapshot.elapsedMs) && snapshot.elapsedMs > 0
      ? `${(snapshot.elapsedMs / 1000).toFixed(1)}s`
      : '';
  const labels = [accountingPriceDescription(snapshot.accounting), elapsed, 'Run ' + id].filter(
    Boolean,
  );
  const summary = snapshot.summary;
  let line = labels.join(' · ');
  const details = threadDetails(run);
  if (!validSummary(summary, run.sequence) || summary.expectedRuns > 1) {
    line += '\n' + details.slice(0, 2).join(' · ');
  }
  const usage =
    validUsage(snapshot.usage) && snapshot.usage
      ? ` · ${snapshot.usage.totalTokens} tokens (${snapshot.usage.inputTokens} in / ${snapshot.usage.outputTokens} out)`
      : '';
  const fallback = safeMrkdwn(
    `\n\n_This run · ID ${id}${elapsed ? ' · ' + elapsed : ''}${usage}_\n_This run: ${accountingDescription(snapshot.accounting)}_\n_${details.join(' · ')}_`,
  );
  let last = parts[parts.length - 1];
  if (
    !last ||
    (last.blocks?.length ?? 0) >= 40 ||
    Buffer.byteLength(last.text + fallback) > chunkLimit
  ) {
    last = { text: '', plain: '', blocks: [] };
    parts.push(last);
  }
  const footer = parseMarkdown(fallback);
  last.plain =
    (last.plain ?? decodeSlackText(last.text)) + inlineDocument(footer, footer.root).plain;
  last.text += fallback;
  (last.blocks ??= []).push({ type: 'context', elements: [{ type: 'mrkdwn', text: line }] });
}

/** Its own block, not more text: the answer may have stopped inside a code block. */
function appendEnding(parts: RenderedMessage[], line: string): void {
  let last = parts[parts.length - 1];
  if (
    !last?.blocks?.length ||
    last.blocks.length >= 40 ||
    Buffer.byteLength(last.text + line) + 2 > chunkLimit
  ) {
    last = { text: '', plain: '', blocks: [] };
    parts.push(last);
  }
  const separator = last.text ? '\n\n' : '';
  last.text += separator + line;
  last.plain += separator + line;
  (last.blocks ??= []).push({ type: 'section', text: { type: 'plain_text', text: line } });
}

function appendFeedback(parts: RenderedMessage[]): void {
  let last = parts[parts.length - 1];
  if (!last || (last.blocks?.length ?? 0) >= 40) {
    last = { text: 'Answer feedback', plain: 'Answer feedback', blocks: [] };
    parts.push(last);
  }
  (last.blocks ??= []).push({
    type: 'context_actions',
    elements: [
      {
        type: 'feedback_buttons',
        action_id: 'channel_feedback',
        positive_button: {
          text: { type: 'plain_text', text: 'Helpful' },
          value: '+1',
          accessibility_label: 'Mark this answer helpful',
        },
        negative_button: {
          text: { type: 'plain_text', text: 'Not helpful' },
          value: '-1',
          accessibility_label: 'Mark this answer not helpful',
        },
      },
    ],
  });
}

export function validArtifact(artifact: ChannelArtifact): boolean {
  return (
    artifact.artifactId.length > 0 &&
    Buffer.byteLength(artifact.artifactId) <= 512 &&
    artifact.filename.length > 0 &&
    Buffer.byteLength(artifact.filename) <= 720 &&
    !artifact.filename.includes('/') &&
    !/[\\\p{Cc}\p{Cf}]/u.test(artifact.filename) &&
    Number.isSafeInteger(artifact.bytes) &&
    artifact.bytes >= 0 &&
    artifact.bytes <= 50 * 1024 * 1024 &&
    /^[a-f0-9]{64}$/.test(artifact.sha256)
  );
}

/** The API offers the answer itself as a file; only the rendered reply shows whether it is needed. */
function isAnswerFile(artifact: ChannelArtifact): boolean {
  return artifact.artifactId === `answer:${artifact.sha256}`;
}

function continueLabel(appTitle: string): string {
  const title = appTitle.trim() || 'LibreChat';
  return `Continue in ${title}`;
}

function continueBlock(url: string, appTitle: string): SlackBlock {
  return linkBlock(url, continueLabel(appTitle));
}

function linkBlock(url: string, label: string): SlackBlock {
  return {
    type: 'context',
    elements: [
      {
        type: 'mrkdwn',
        text: `<${escapeSlackText(url)}|${escapeSlackText(label)}>`,
      },
    ],
  };
}

function appendLink(parts: RenderedMessage[], url: string, label: string): void {
  const link = `<${escapeSlackText(url)}|${escapeSlackText(label)}>`;
  const plainLink = `${label} (${url})`;
  let last = parts[parts.length - 1];
  if (
    !last ||
    (last.blocks?.length ?? 0) >= 40 ||
    Buffer.byteLength(last.text + (last.text ? '\n\n' : '') + link) > chunkLimit
  ) {
    last = { text: '', plain: '', blocks: [] };
    parts.push(last);
  }
  const separator = last.text ? '\n\n' : '';
  last.plain = (last.plain ?? decodeSlackText(last.text)) + separator + plainLink;
  last.text += separator + link;
  (last.blocks ??= []).push(linkBlock(url, label));
}

function appendRetry(parts: RenderedMessage[], run: ChannelRunView): void {
  let last = parts[parts.length - 1];
  if (!last || (last.blocks?.length ?? 0) >= 40) {
    last = { text: 'Retry', plain: 'Retry', blocks: [] };
    parts.push(last);
  }
  (last.blocks ??= []).push({
    type: 'actions',
    elements: [
      {
        type: 'button',
        text: { type: 'plain_text', text: 'Retry' },
        action_id: 'channel_run_retry',
        value: JSON.stringify({ runId: run.runId, revision: run.revision }),
      },
    ],
  });
}

export interface SlackPlanOptions {
  telemetryFooter?: boolean;
  appTitle?: string;
  /** Where the sender signs in, for a run that ended for want of it. Used in a direct chat only. */
  signInUrl?: string;
}

const notStarted = 'This request could not be started.';
const unknownFailure = 'Something went wrong while generating a reply.';
/** Reasons about the sender alone. A channel is told only that the run failed. */
const PERSONAL_FAILURES: ReadonlySet<ChannelRunFailureCode> = new Set([
  'user_key',
  'insufficient_quota',
  'tool_sign_in',
  'tool_company_sign_in',
  'tool_denied',
  'access_denied',
  'model_not_found',
  'terms_not_accepted',
  'TWO_FACTOR_ENROLLMENT_REQUIRED',
  'background_sign_in_required',
  'plugin_refused',
  'plugin_check_failed',
  'start_refused',
]);
/** Reasons the sender can put right in the conversation itself. */
const FIXABLE_FAILURES: ReadonlySet<ChannelRunFailureCode> = new Set([
  'model_sign_in',
  'user_key',
  'tool_sign_in',
  'tool_company_sign_in',
]);
/** Reasons somebody has to look up in the log, which the run's last characters find. */
const TRACED_FAILURES: ReadonlySet<ChannelRunFailureCode> = new Set([
  'model_sign_in',
  'model_unavailable',
]);
const FAILURE_CODE_MESSAGES: Record<ChannelRunFailureCode, string> = {
  model_sign_in:
    'The AI provider of this agent did not accept the sign-in. If you use your own API key, renew it in LibreChat; otherwise an administrator has to renew it.',
  user_key:
    'Your API key for this agent’s AI provider is missing, expired or not accepted. Renew it in LibreChat, then ask again.',
  model_unavailable:
    'The model of this agent is not available any more. The owner or an editor of the agent can change it.',
  model_busy: 'The AI provider of this agent is busy or not reachable. Try again in a moment.',
  input_too_long:
    'This is too long for the model. Start a new thread, or send a shorter message or fewer files.',
  content_blocked: 'The content filter blocked this request. Change the message and ask again.',
  step_limit: 'The agent reached its step limit before it finished. Ask for something smaller.',
  timed_out: 'The agent took too long and was stopped. Try again.',
  not_started_in_time: `${notStarted} The agent was not available in time. Try again later.`,
  tool_sign_in: 'A tool of this agent needs your sign-in. Open LibreChat, sign in, then ask again.',
  tool_company_sign_in:
    'A tool of this agent acts as you with your company sign-in, which this chat does not have. Ask the agent in LibreChat instead, or ask your administrator.',
  tool_missing:
    'A tool server of this agent is not set up any more. The owner or an editor of the agent has to remove or replace it.',
  tool_denied:
    'You may not use a tool server this agent needs. An administrator can allow it for your role.',
  tool_unavailable: 'A tool server of this agent did not respond. Try again in a moment.',
  inbound_files_missing_scope:
    'I couldn’t read the attached Slack file because this Slack app is missing the files:read permission. Reconnect the Slack app to enable file reading.',
  inbound_files_vision_disabled:
    'I couldn’t read the attached image because this agent does not have vision enabled.',
  inbound_files_disabled:
    'I couldn’t read the attached file because file uploads are disabled for this agent.',
  inbound_files_document_unsupported:
    'I couldn’t read the attached document because this agent’s model does not support document inputs.',
  inbound_files_too_large:
    'I couldn’t read the attached file because it exceeds the configured size or text length limit.',
  inbound_files_unsupported_type:
    'I couldn’t read the attached file because its file type is not supported (supported: PNG, JPEG, GIF, WebP, PDF, CSV, and plain-text snippets).',
  inbound_files_unreadable:
    'I couldn’t read the attached Slack file. Try sending a PNG, JPEG, GIF, WebP, PDF, CSV, or plain-text file within the size limit.',
  access_denied: `${notStarted} You don't have access to this agent in LibreChat. Ask its owner or your administrator for access.`,
  model_not_found: `${notStarted} This agent is not available to you in LibreChat. Ask your administrator, or use another agent.`,
  response_not_found: `${notStarted} The conversation of this thread is no longer in LibreChat. Start a new thread.`,
  insufficient_quota: `${notStarted} Your LibreChat balance is used up. Try again when it has been topped up.`,
  terms_not_accepted: `${notStarted} Open LibreChat, accept the terms of service, and ask again.`,
  content_policy_violation: `${notStarted} The moderation check refused it.`,
  TWO_FACTOR_ENROLLMENT_REQUIRED: `${notStarted} Set up two-factor authentication in LibreChat, and ask again.`,
  background_sign_in_required: `${notStarted} It needs your sign-in to act as you. Sign in, then send your message again.`,
  plugin_refused: `${notStarted} A plugin did not let this message through.`,
  plugin_check_failed: `${notStarted} A plugin could not check this message. Try again later, or ask your administrator.`,
  start_refused: `${notStarted} Open LibreChat to check your account, or ask your administrator.`,
};

/** Said after an answer written without some of the agent's tools. */
const LEFT_OUT_NOTICES: Partial<Record<ChannelRunFailureCode, string>> = {
  tool_sign_in:
    'I answered without a tool that needs your sign-in. Open LibreChat, sign in, then ask again.',
  tool_company_sign_in:
    'I answered without a tool that acts as you with your company sign-in, which this chat does not have. Ask the agent in LibreChat instead, or ask your administrator.',
  tool_missing:
    'I answered without a tool server that is not set up any more. The owner or an editor of the agent has to remove or replace it.',
  tool_denied:
    'I answered without a tool server you may not use. An administrator can allow it for your role.',
  tool_unavailable: 'I answered without a tool server that did not respond.',
};

/** Ends an answer that is not whole. */
const INCOMPLETE_NOTICES: Record<ChannelRunIncomplete, string> = {
  max_output_tokens: 'The reply stops here because it reached the model’s length limit.',
  max_tool_calls: 'The agent stopped here because it reached its step limit.',
  content_filter: 'The reply stops here because the model provider’s content filter ended it.',
};

/** The sentences name the product as this server is called. */
function named(text: string, appTitle: string): string {
  return text.replaceAll('LibreChat', () => appTitle);
}

/** Whether others than the sender read what is said about this run. */
function shared({ admission }: ChannelRunView): boolean {
  return !admission.externalChannelId.startsWith('D');
}

function failureText(run: ChannelRunView, appTitle: string): string {
  const code = run.snapshot?.failureCode;
  const trace = ` (code ${run.runId.slice(-8)})`;
  if (!code || !FAILURE_CODE_MESSAGES[code]) return `${unknownFailure} Please try again.${trace}`;
  if (PERSONAL_FAILURES.has(code) && shared(run)) {
    const failed = run.snapshot?.responseId ? unknownFailure : notStarted;
    return `${failed} The reason is only for you, so I send it privately.`;
  }
  const text = run.snapshot?.failureReason
    ? `${notStarted} ${run.snapshot.failureReason}`
    : named(FAILURE_CODE_MESSAGES[code], appTitle);
  return TRACED_FAILURES.has(code) ? text + trace : text;
}

function leftOutText(run: ChannelRunView, appTitle: string): string | undefined {
  const code = run.snapshot?.status === 'completed' ? run.snapshot.toolsLeftOut : undefined;
  if (!code) return undefined;
  if (PERSONAL_FAILURES.has(code) && shared(run))
    return 'I answered without one of this agent’s tools.';
  const text = LEFT_OUT_NOTICES[code];
  return text && named(text, appTitle);
}

/**
 * What a shared thread may not read about the sender, to be told to them alone: with a link to
 * sign in or to the conversation where they can put it right there.
 */
export function privateReason(
  run: ChannelRunView,
  appTitle: string,
  signInUrl?: string,
): { text: string; blocks?: SlackBlock[] } | undefined {
  const { snapshot, conversationUrl } = run;
  if (!snapshot || !shared(run)) return undefined;
  const failed = snapshot.status === 'failed';
  const completed = snapshot.status === 'completed' ? snapshot.toolsLeftOut : undefined;
  const code = failed ? snapshot.failureCode : completed;
  if (!code || !PERSONAL_FAILURES.has(code)) return undefined;
  if (failed && snapshot.failureReason) {
    const text = `${notStarted} ${snapshot.failureReason}`;
    return {
      text: escapeSlackText(text),
      blocks: [{ type: 'section', text: { type: 'plain_text', text } }],
    };
  }
  const sentence = failed ? FAILURE_CODE_MESSAGES[code] : LEFT_OUT_NOTICES[code];
  if (!sentence) return undefined;
  const text = named(sentence, appTitle);
  const signIn = signInUrl ?? run.signInUrl;
  let link: SlackBlock | undefined;
  if (code === 'background_sign_in_required') {
    if (signIn && safePrivateURL(signIn)) link = linkBlock(signIn, 'Sign in');
  } else if (
    FIXABLE_FAILURES.has(code) &&
    conversationUrl &&
    safeConversationURL(conversationUrl)
  ) {
    link = continueBlock(conversationUrl, appTitle);
  }
  if (!link) return { text };
  return {
    text,
    blocks: [{ type: 'section', text: { type: 'plain_text', text } }, link],
  };
}

/** The value without the last occurrence of each line that was added to it. */
function without(value: string, lines: readonly (string | false | undefined)[]): string {
  return lines.reduce<string>((text, line) => {
    const at = line ? text.lastIndexOf(line) : -1;
    return line && at >= 0 ? text.slice(0, at) + text.slice(at + line.length) : text;
  }, value);
}

/** What follows an answer about what it could not include. */
function notices(run: ChannelRunView, appTitle: string): string {
  return [
    leftOutText(run, appTitle),
    run.snapshot?.artifactsUnavailable && 'Attachments are unavailable. The answer is preserved.',
  ]
    .filter(Boolean)
    .map((line) => `\n\n${line}`)
    .join('');
}

export function makeSlackPlan(
  run: ChannelRunView,
  native = false,
  maxDeliveryParts = channelStorageConfigSchema.shape.maxDeliveryParts.parse(undefined),
  options: SlackPlanOptions = {},
): ChannelDeliveryPlan {
  const budget = channelStorageConfigSchema.shape.maxDeliveryParts.parse(maxDeliveryParts);
  if (run.plan) {
    throw new Error('Existing delivery plans must not be regenerated');
  }
  const snapshot = run.snapshot;
  if (!snapshot || !['completed', 'failed', 'cancelled'].includes(snapshot.status)) {
    throw new Error('Missing terminal snapshot');
  }
  if (snapshot.status === 'completed' && !snapshot.responseId) {
    throw new Error('Completed snapshot has no response cursor');
  }
  const incomplete = snapshot.incomplete && INCOMPLETE_NOTICES[snapshot.incomplete];
  // A run that ended early keeps what it had written, without a view it had only begun.
  let answer =
    incomplete || snapshot.status === 'cancelled'
      ? withoutOpenPresentation(snapshot.text)
      : snapshot.text;
  const empty = snapshot.status === 'completed' && !answer.trim();
  // A cancelled run that stored nothing only says it was cancelled.
  const appTitle = options.appTitle?.trim() || 'LibreChat';
  const stopped = snapshot.status === 'cancelled' && Boolean(answer.trim());
  const ending = stopped ? 'Stopped.' : !empty && incomplete;
  if (snapshot.status === 'failed') {
    answer = failureText(run, appTitle);
  } else if (snapshot.status === 'cancelled' && !stopped) {
    answer = 'This request was cancelled.';
  }
  /** The reply itself carries the sign-in link in a direct chat, so the person gets one message. */
  const signInTarget = options.signInUrl ?? run.signInUrl;
  const signIn =
    !shared(run) &&
    snapshot.status === 'failed' &&
    snapshot.failureCode === 'background_sign_in_required' &&
    signInTarget &&
    safePrivateURL(signInTarget)
      ? signInTarget
      : undefined;
  if (empty) {
    answer =
      (incomplete || 'The Agent finished without a text reply.') +
      (snapshot.artifacts?.length
        ? ' Attachments are subject to this channel’s delivery limits.'
        : '');
  }
  const notice = notices(run, appTitle);
  let messages: RenderedMessage[];
  if (ending) {
    messages = renderRichAnswer(answer, native);
    appendEnding(messages, ending + notice);
  } else if (snapshot.status === 'completed') messages = renderRichAnswer(answer, native, notice);
  else
    messages = native ? renderAgentAnswer(answer + notice) : renderSlackDocument(answer + notice);
  let lossy = messages.some((message) => message.degraded);
  let hidden = messages.filter((message) => message.view).length;
  if (options.telemetryFooter) {
    appendFooter(messages, run);
  }
  const continueUrl =
    run.conversationUrl && safeConversationURL(run.conversationUrl)
      ? run.conversationUrl
      : undefined;
  const fixable =
    snapshot.status === 'failed' &&
    !shared(run) &&
    !!snapshot.failureCode &&
    FIXABLE_FAILURES.has(snapshot.failureCode);
  const showContinue = Boolean(
    continueUrl && (snapshot.status === 'completed' || stopped || fixable),
  );
  const plainBeforeContinue = messages.map((message) => message.plain).join('\n\n');
  if (showContinue && continueUrl) {
    appendLink(messages, continueUrl, continueLabel(appTitle));
  }
  if (signIn) appendLink(messages, signIn, 'Sign in');
  if (native && snapshot.status === 'completed' && !empty) {
    appendFeedback(messages);
  }
  if (snapshot.status === 'failed' && snapshot.retryable) {
    appendRetry(messages, run);
  }
  if (messages.length > budget) {
    const label = continueLabel(appTitle);
    const continueFallback =
      showContinue && continueUrl
        ? `\n\n<${escapeSlackText(continueUrl)}|${escapeSlackText(label)}>`
        : '';
    /** Said once, at the end of what is kept: the cut is made in the text without it. */
    const closing = (ending ? `\n\n${ending}` : '') + notice;
    const written = without(plainBeforeContinue, [notice, ending && `\n\n${ending}`]);
    const shortNotice =
      '\n\nReply shortened to fit this channel’s delivery limit.' +
      (showContinue ? '' : ' The full answer remains in the saved execution.');
    const reserved =
      Buffer.byteLength(escapeSlackText(closing + shortNotice)) +
      Buffer.byteLength(continueFallback);
    const plain = plainChunks(written, chunkLimit - reserved);
    let selected = plain;
    if (plain.length > budget) {
      const file =
        snapshot.status === 'completed' &&
        snapshot.artifacts?.some((artifact) => isAnswerFile(artifact) && validArtifact(artifact));
      // The file that makes up for the cut text, and its status line, need two parts of their own.
      selected = plain.slice(0, file && budget > 2 ? budget - 2 : budget);
      selected[selected.length - 1] += closing + shortNotice;
      lossy = true;
    } else selected[selected.length - 1] += closing;
    messages = selected.map(plainMessage);
    if (showContinue && continueUrl) {
      const last = messages[messages.length - 1];
      last.text += continueFallback;
      last.plain += `\n\n${label} (${continueUrl})`;
      (last.blocks ??= []).push(continueBlock(continueUrl, appTitle));
    }
  }
  if (!messages.length || messages.length > budget) {
    throw new Error('Durable answer exceeds part budget');
  }
  const parts: ChannelDeliveryPart[] = messages.map((message, index) => {
    const presentation = presentationFor(message);
    if (message.view && presentation) hidden--;
    return {
      operationId: `${run.runId}:reply:${index}`,
      kind: 'message',
      required: true,
      text: message.text,
      ...(presentation ? { presentation } : {}),
    };
  });
  // Shortening, the footer or the feedback buttons can each cost a view its formatting.
  lossy ||= hidden > 0;
  const summary = snapshot.summary;
  const traceUrl = validSummary(summary, run.sequence) && summary.session?.url;
  if (traceUrl && safeSummarySessionURL(traceUrl)) {
    parts.push({
      operationId: `${run.runId}:trace:0`,
      kind: 'message',
      required: false,
      text: safeMrkdwn(`[View session](${traceUrl})`),
      traceUrl,
    });
  }
  const seen = new Set<string>();
  let invalid = false;
  if (snapshot.status === 'completed') {
    for (const [index, artifact] of (snapshot.artifacts ?? []).entries()) {
      if (isAnswerFile(artifact) && !lossy) continue;
      if (index >= 20 || !validArtifact(artifact) || seen.has(artifact.artifactId)) {
        invalid = true;
        continue;
      }
      seen.add(artifact.artifactId);
      parts.push({
        operationId: `${run.runId}:artifact:${index}`,
        kind: 'artifact',
        required: false,
        artifactId: artifact.artifactId,
        text: artifact.filename,
      });
    }
  }
  if (seen.size) {
    parts.push({
      operationId: `${run.runId}:artifact-status`,
      kind: 'message',
      required: false,
      text: artifactFailureNotice,
    });
  }
  if (invalid) {
    parts.push({
      operationId: `${run.runId}:artifact-unavailable`,
      kind: 'message',
      required: false,
      text: 'One or more attachments are unavailable. The answer is preserved.',
    });
  }
  if (parts.length > budget) {
    const required = parts.filter((part) => part.required);
    const remaining = budget - required.length;
    // Artifact delivery and its failure notice form a group. Never publish uploads without it.
    const optional = parts.filter(
      (part) =>
        !part.required &&
        part.kind !== 'artifact' &&
        !part.operationId.endsWith(':artifact-status'),
    );
    const artifacts = parts.filter((part) => part.kind === 'artifact');
    const status = parts.find((part) => part.operationId.endsWith(':artifact-status'));
    const selected = remaining >= 2 && status ? [...artifacts.slice(0, remaining - 1), status] : [];
    selected.push(...optional.slice(0, remaining - selected.length));
    parts.splice(0, parts.length, ...required, ...selected);
    const last = required[required.length - 1];
    const notice =
      '\n\nSome attachments or session links were omitted by this channel’s delivery limit.';
    last.text += notice;
    const message = durableSlackMessage(last, rendererVersion);
    const blocks = message.blocks && [
      ...message.blocks,
      {
        type: 'section' as const,
        text: { type: 'plain_text' as const, text: notice.trim() },
      },
    ];
    // Preserve formatting when it fits; fallback obeys the same block and payload boundary.
    last.presentation =
      presentationFor({ text: last.text, blocks }) ??
      presentationFor(plainMessage(messages[required.length - 1].plain + notice));
  }
  const plan = { revision: '', rendererVersion, parts };
  plan.revision = createHash('sha256').update(JSON.stringify(plan)).digest('hex');
  return plan;
}

const trailingBlockTypes = new Set<SlackBlock['type']>(['context', 'actions', 'context_actions']);
const nonStreamableBodyTypes = new Set<SlackBlock['type']>([
  'table',
  'data_visualization',
  'data_table',
  'card',
  'carousel',
  'container',
  'layout',
]);

function hasUnsafeMarkdownLink(document: MarkdownDocument): boolean {
  if (!document.sourcePositions) return true;
  const pending: Nodes[] = [document.root];
  while (pending.length) {
    const node = pending.pop()!;
    if (
      node.type === 'link' ||
      node.type === 'image' ||
      node.type === 'linkReference' ||
      node.type === 'imageReference'
    ) {
      const target = 'url' in node ? node : document.definitions.get(node.identifier);
      if (!target?.url || !displayUrl(target.url)) return true;
    } else if (node.type === 'definition') {
      if (!displayUrl(node.url)) return true;
    }
    if ('children' in node) {
      for (const child of node.children) pending.push(child);
    }
  }
  return false;
}

/**
 * Returns the remaining markdown tail and trailing blocks needed to finalize a single-part
 * streamed reply in place via `chat.stopStream`, or null when delivery must fall back to
 * posting the durable plan via `chat.postMessage`.
 */
export function streamFinalization(
  run: ChannelRunView,
  parts: readonly ChannelDeliveryPart[],
  shown: string,
  renderer: string,
  appTitle = 'LibreChat',
): { tail: string; blocks: SlackBlock[] } | null {
  const snapshot = run.snapshot;
  if (
    !snapshot ||
    snapshot.status !== 'completed' ||
    snapshot.incomplete ||
    !snapshot.text.trim() ||
    parts.filter((part) => part.required).length !== 1
  )
    return null;
  const part = parts[0];
  if (!part || part.kind !== 'message' || !part.required || !part.presentation) return null;
  const notice = notices(run, appTitle);
  const finalSource = snapshot.text + notice;
  if (
    finalSource.length > PREVIEW_MAX_CHARS ||
    viewStart(finalSource) >= 0 ||
    /<[@!#]/.test(finalSource) ||
    parsePresentation(snapshot.text) ||
    isBrokenPresentation(snapshot.text)
  )
    return null;
  if (hasUnsafeMarkdownLink(parseMarkdown(finalSource))) return null;
  if (!finalSource.startsWith(shown)) return null;
  const message = durableSlackMessage(part, renderer);
  const blocks = message.blocks ?? [];
  if (!blocks.length) return null;
  let split = blocks.length;
  while (split > 0 && trailingBlockTypes.has(blocks[split - 1].type)) split--;
  if (split === 0) return null;
  const bodyBlocks = blocks.slice(0, split);
  if (
    bodyBlocks.some(
      (block) =>
        nonStreamableBodyTypes.has(block.type) ||
        (block.type === 'section' &&
          block.text.type === 'plain_text' &&
          (block.text.text.includes('Reply shortened') || block.text.text.includes('omitted'))),
    ) ||
    part.text.includes('omitted by this channel')
  )
    return null;
  return {
    tail: finalSource.slice(shown.length),
    blocks: blocks.slice(split),
  };
}
