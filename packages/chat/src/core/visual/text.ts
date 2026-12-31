import type { Visual, VisualArrow, VisualBox, VisualCell, VisualReading } from './format';
import type { MdastNode } from '../parts/splitMarkdown';
import { VISUAL_LANGUAGE, readVisual } from './format';
import { parseToMdast } from '../parts/splitMarkdown';
import { formatNumber, formatResult } from './number';
import { readFormula } from './formula';

/** The words the text version of a visual needs beside the model's own. */
export interface VisualWords {
  yes: string;
  no: string;
  /** Beside a value that is not measured. */
  estimate: string;
  /** In place of a value that was taken out as private. */
  hidden: string;
  /** Says of an area chart that its series do not add up. */
  overlap: string;
  /** Beside the option a comparison advises. */
  recommended: string;
  /** Beside the event a timeline has reached. */
  now: string;
}

/** A visual in words: what a screen reader reads, what a copy holds, and what stands in for it. */
export interface VisualText {
  title?: string;
  summary?: string;
  /** How to read the values, where that is not plain from them. */
  note?: string;
  /** The heads of the columns. The first cell of every row names the row. */
  head?: string[];
  rows: string[][];
}

const EN: VisualWords = {
  yes: 'yes',
  no: 'no',
  estimate: 'estimate',
  hidden: 'hidden',
  overlap: 'The areas overlap. They do not add up to a total.',
  recommended: 'recommended',
  now: 'now',
};

const cellText = (cell: VisualCell | undefined, words: VisualWords): string => {
  if (cell == null) {
    return '–';
  }
  if (typeof cell === 'boolean') {
    return cell ? words.yes : words.no;
  }
  return typeof cell === 'number' ? formatNumber(cell) : cell;
};

/** Each box with where it leads to, in the order they were written. */
function flowRows(nodes: VisualBox[], edges: VisualArrow[]): string[][] {
  const names = new Map(nodes.map(({ id, label }) => [id, label]));
  return nodes.map(({ id, label, detail }) => [
    detail ? `${label} (${detail})` : label,
    edges
      .filter((edge) => edge.from === id)
      .map((edge) => `${edge.label ? `${edge.label} ` : ''}→ ${names.get(edge.to) ?? edge.to}`)
      .join('; '),
  ]);
}

function tableOf(visual: Visual, words: VisualWords): Pick<VisualText, 'note' | 'head' | 'rows'> {
  switch (visual.kind) {
    case 'line':
    case 'area':
    case 'bar':
      return {
        note: visual.kind === 'area' && visual.series.length > 1 ? words.overlap : undefined,
        head: ['', ...visual.series.map(({ name }) => name)],
        rows: visual.x.map((label, index) => [
          label,
          ...visual.series.map(({ values, hidden, projectedFrom }) => {
            const value = values[index];
            if (value == null) {
              return hidden.includes(index) ? words.hidden : '–';
            }
            const text = formatNumber(value, visual.unit);
            return projectedFrom !== undefined && index >= projectedFrom
              ? `${text} (${words.estimate})`
              : text;
          }),
        ]),
      };
    case 'compare':
      return {
        head: [
          '',
          ...visual.options.map(({ name, note, recommended }) => {
            const notes = [recommended && words.recommended, note].filter(Boolean).join(', ');
            return notes ? `${name} (${notes})` : name;
          }),
        ],
        rows: visual.rows.map(({ label, values }) => [
          label,
          ...visual.options.map((_, index) => cellText(values[index], words)),
        ]),
      };
    case 'flow':
      return { rows: flowRows(visual.nodes, visual.edges) };
    case 'timeline':
      return {
        rows: visual.events.map(({ when = '', title, detail, state }) => [
          state === 'now' ? [when, `(${words.now})`].filter(Boolean).join(' ') : when,
          detail ? `${title}: ${detail}` : title,
        ]),
      };
    case 'calculator': {
      const scope = Object.fromEntries(visual.inputs.map(({ id, value }) => [id, value]));
      return {
        rows: [
          ...visual.inputs.map(({ label, value, unit }) => [label, formatNumber(value, unit)]),
          ...visual.outputs.map(({ label, formula, unit, decimals }) => {
            const read = readFormula(formula, Object.keys(scope));
            return [label, read ? formatResult(read(scope), unit, decimals) : formula];
          }),
        ],
      };
    }
  }
}

/** The visual in words, or `null` where the block has none a reader could use. */
export function describeVisual(
  { visual, title, summary }: VisualReading,
  words: VisualWords = EN,
): VisualText | null {
  const table = visual ? tableOf(visual, words) : { rows: [] };
  return title || summary || table.rows.length > 0 ? { title, summary, ...table } : null;
}

const escapeCell = (text: string): string => text.replace(/[\\|]/g, '\\$&');
const line = (cells: string[]): string => `| ${cells.map(escapeCell).join(' | ')} |`;

function toMarkdown({ title, summary, note, head, rows }: VisualText): string {
  const width = Math.max(head?.length ?? 0, ...rows.map((row) => row.length));
  const blank = Array.from({ length: width }, () => '');
  const table =
    rows.length > 0
      ? [line(head ?? blank), `|${' --- |'.repeat(width)}`, ...rows.map(line)].join('\n')
      : undefined;
  return [title && `**${title}**`, summary, note, table].filter(Boolean).join('\n\n');
}

const HAS_VISUAL = new RegExp(`(?:\`{3}|~{3})[ \\t]*${VISUAL_LANGUAGE}(?:\\s|$)`);

function blocksOf(node: MdastNode, found: MdastNode[] = []): MdastNode[] {
  if (node.type === 'code' && node.lang === VISUAL_LANGUAGE) {
    found.push(node);
  }
  node.children?.forEach((child) => blocksOf(child, found));
  return found;
}

function replaceVisuals(
  markdown: string,
  replace: (text: VisualText) => string,
  words?: VisualWords,
): string {
  if (!HAS_VISUAL.test(markdown)) {
    return markdown;
  }
  let result = '';
  let from = 0;
  for (const { value = '', position } of blocksOf(parseToMdast(markdown))) {
    const start = position?.start?.offset;
    const end = position?.end?.offset;
    const text = describeVisual(readVisual(value), words);
    if (start === undefined || end === undefined || !text) {
      continue;
    }
    /** What stands before the block on its line, such as the indentation of a list, goes on. */
    const lineStart = markdown.lastIndexOf('\n', start - 1) + 1;
    const indent = markdown.slice(lineStart, start).replace(/[^\s>]/g, ' ');
    result += markdown.slice(from, start) + replace(text).replace(/\n/g, `\n${indent}`);
    from = end;
  }
  return result + markdown.slice(from);
}

/** The same markdown with each visual in words, for a place that cannot draw one. The words beside
 *  the model's own are English unless `words` has them, as from `visualWords`. */
export const visualsToText = (markdown: string, words?: VisualWords): string =>
  replaceVisuals(markdown, toMarkdown, words);

/** The same markdown with each visual as its one sentence, for a voice. */
export const visualsToSpeech = (markdown: string): string =>
  replaceVisuals(markdown, ({ title, summary }) => summary ?? title ?? '');
