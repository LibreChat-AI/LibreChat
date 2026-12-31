import { fromMarkdown } from 'mdast-util-from-markdown';
import {
  VISUAL_LANGUAGE,
  describeVisual,
  readVisual,
  visualToMarkdown,
} from 'librechat-data-provider';
import type { Visual, VisualReading, VisualText } from 'librechat-data-provider';
import type { Code, Nodes } from 'mdast';
import type { DataComponent } from './presentation';
import { dataComponentSchema, viewStart } from './presentation';

/** More than this is not read as Markdown, as for a presentation. */
const maxBytes = 128_000;
const clip = (value: string, limit: number): string => {
  const points = [...value];
  return points.length > limit
    ? `${points
        .slice(0, limit - 1)
        .join('')
        .trimEnd()}…`
    : value;
};
const filled = (cell: string): string => cell || '–';
/** Over the labels, which have no name of their own. Slack wants a character in every cell. */
const NO_NAME = '\u00A0';
const special = /[\\`*_~[\]<>#|]/g;
const escape = (value: string): string => value.replace(special, '\\$&');

/** Slack's own chart. It has no mark for an estimate or a gap, so those become a table. */
function chartOf(visual: Visual, title: string): object | undefined {
  if (visual.kind !== 'line' && visual.kind !== 'area' && visual.kind !== 'bar') return undefined;
  if (visual.series.some(({ projectedFrom }) => projectedFrom !== undefined)) return undefined;
  return {
    type: 'chart',
    title: clip(title, 50),
    chart: {
      type: visual.kind,
      series: visual.series.map(({ name, values }) => ({
        name,
        data: visual.x.map((label, index) => ({ label, value: values[index] })),
      })),
      axis_config: { categories: visual.x, ...(visual.unit ? { y_label: visual.unit } : {}) },
    },
  };
}

function tableOf(visual: Visual, { head, rows }: VisualText, title: string): object | undefined {
  const table = { type: 'table', title: clip(title, 150) };
  switch (visual.kind) {
    case 'flow':
      return undefined;
    case 'timeline': {
      const states = { done: 'Done', now: 'Now', next: 'Next' };
      const hasState = visual.events.some(({ state }) => state);
      return {
        ...table,
        columns: ['When', 'What', ...(hasState ? ['State'] : [])],
        rows: visual.events.map(({ when = '', title: name, detail, state }) => [
          filled(when),
          filled(detail ? `${name}: ${detail}` : name),
          ...(hasState ? [state ? states[state] : '–'] : []),
        ]),
      };
    }
    default:
      return {
        ...table,
        columns: [NO_NAME, ...(head ? head.slice(1).map(filled) : ['Value'])],
        rows: rows.map((row) => row.map(filled)),
      };
  }
}

/** Slack cannot draw a flow: each step, and where it leads. */
const listOf = (rows: string[][]): string =>
  rows
    .map(([name, leads = '']) => {
      const colon = leads.startsWith('→') || /[?!:]$/.test(name) ? '' : ':';
      const next = leads && `${colon} ${escape(leads)}`;
      return `- ${escape(name)}${next}`;
    })
    .join('\n');

interface Shown {
  /** Markdown that stands where the visual was written. */
  text: string;
  component?: DataComponent;
}

function show(reading: VisualReading): Shown | null {
  const text = describeVisual(reading);
  if (!text) return null;
  const { visual, whole, drawable } = reading;
  const { title, summary, note } = text;
  /** Half of the values would say something else than all of them. */
  if (!whole) {
    return title || summary ? { text: visualToMarkdown({ title, summary, rows: [] }) } : null;
  }
  if (!visual || !drawable) return { text: visualToMarkdown(text) };
  if (visual.kind === 'flow') {
    return {
      text: [visualToMarkdown({ title, summary, rows: [] }), listOf(text.rows)]
        .filter(Boolean)
        .join('\n\n'),
    };
  }
  const name = title ?? visual.kind[0].toUpperCase() + visual.kind.slice(1);
  /** The schema knows Slack's limits, so what it refuses becomes the next simpler form. */
  for (const candidate of [chartOf(visual, name), tableOf(visual, text, name)]) {
    const { success, data } = dataComponentSchema.safeParse(candidate);
    if (!success) continue;
    const isWhole = data.type === 'chart' ? [...name].length <= 50 : [...name].length <= 150;
    const sliders =
      visual.kind === 'calculator' ? 'The sliders are in the chat in the browser.' : undefined;
    const lead = { title: isWhole ? undefined : title, summary, note: note ?? sliders, rows: [] };
    return { text: visualToMarkdown(lead), component: data };
  }
  return { text: visualToMarkdown(text) };
}

function visualsIn(node: Nodes, found: Code[] = []): Code[] {
  if (node.type === 'code' && node.lang === VISUAL_LANGUAGE) found.push(node);
  if ('children' in node) node.children.forEach((child) => visualsIn(child, found));
  return found;
}

/** Whether the fence was closed. Without that the answer ended in the middle of the block. */
const isClosed = (block: string): boolean => /\n[ \t>]*(?:`{3,}|~{3,})[ \t]*$/.test(block);

/**
 * An answer as Markdown and the charts and tables in it, in the order they were written. What
 * Slack cannot draw is in words in the Markdown. A chart inside a list or a quote follows it.
 */
export function splitVisuals(value: string): (string | DataComponent)[] {
  if (viewStart(value) < 0 || Buffer.byteLength(value) > maxBytes) return [value];
  const parts: (string | DataComponent)[] = [];
  let text = '';
  let from = 0;
  const blocks = fromMarkdown(value).children;
  /** Where the links of an answer lead can stand at its end. Each message has to know it. */
  const targets = blocks
    .filter(({ type }) => type === 'definition')
    .map(({ position }) => value.slice(position?.start.offset, position?.end.offset))
    .join('\n');
  const flush = () => {
    const written = text.replace(/^(?:[ \t]*\n)+/, '').trimEnd();
    text = '';
    if (fromMarkdown(written).children.every(({ type }) => type === 'definition')) return;
    parts.push(targets && written.includes('[') ? `${written}\n\n${targets}` : written);
  };
  for (const node of blocks) {
    const components: DataComponent[] = [];
    for (const { value: source, position } of visualsIn(node)) {
      const start = position?.start.offset;
      const end = position?.end.offset;
      if (start === undefined || end === undefined) continue;
      const shown = show(readVisual(source));
      /** Without a word that could be read it stays the code it is, unless it was cut off. */
      if (!shown && isClosed(value.slice(start, end))) continue;
      const lineStart = value.lastIndexOf('\n', start - 1) + 1;
      const indent = value.slice(lineStart, start).replace(/[^\s>]/g, ' ');
      text += value.slice(from, start) + (shown?.text ?? '').replace(/\n/g, `\n${indent}`);
      from = end;
      if (shown?.component) components.push(shown.component);
    }
    const end = node.position?.end.offset;
    if (components.length === 0 || end === undefined) continue;
    text += value.slice(from, end);
    from = end;
    flush();
    parts.push(...components);
  }
  text += value.slice(from);
  flush();
  return parts;
}
