import { MAX_FORMULA_LENGTH, readFormula } from './formula';
import { isHidden, readJson } from './json';

/** The language of the fenced block a visual is written in. */
export const VISUAL_LANGUAGE = 'visual';

/**
 * The version of the format this package draws. A block may name its own in `v`; without one it is
 * version 1. A newer block is shown as text, so a chat stays readable where it cannot be drawn.
 */
export const VISUAL_VERSION = 1;

/**
 * How much one drawing holds. These belong to the format and not to a deployment: past them a
 * drawing cannot be read any more, and the text version, which has every value, takes over.
 */
export const VISUAL_LIMITS = {
  /** Characters of the whole block. */
  source: 24_000,
  title: 200,
  summary: 1_200,
  /** Characters of a name, a label or a cell. */
  label: 160,
  points: 200,
  series: 8,
  options: 6,
  rows: 30,
  boxes: 40,
  arrows: 80,
  events: 30,
  inputs: 8,
  outputs: 8,
} as const;

/** Names a series color can be asked for with, and the theme color each stands for. */
const COLORS: ReadonlyMap<string, number> = new Map([
  ['blue', 0],
  ['orange', 1],
  ['teal', 2],
  ['yellow', 3],
  ['pink', 4],
  ['purple', 5],
  ['green', 6],
  ['indigo', 7],
]);

interface Described {
  title?: string;
  /** One sentence with what the drawing shows. */
  summary?: string;
}

export interface VisualSeries {
  name: string;
  /** `null` is a point without a value. */
  values: (number | null)[];
  /** Which of them have a value that was taken out as private. */
  hidden: number[];
  /** The first point that is an estimate. */
  projectedFrom?: number;
  /** Which of the theme's eight series colors it has, from 0. */
  color: number;
}

export interface ChartVisual extends Described {
  kind: 'line' | 'area' | 'bar';
  unit?: string;
  x: string[];
  series: VisualSeries[];
}

export type VisualCell = string | number | boolean | null;

export interface CompareVisual extends Described {
  kind: 'compare';
  options: { name: string; note?: string; recommended: boolean }[];
  rows: { label: string; values: VisualCell[] }[];
}

export type VisualBoxType = 'start' | 'step' | 'decision' | 'end';

export interface VisualBox {
  id: string;
  label: string;
  detail?: string;
  type: VisualBoxType;
}

export interface VisualArrow {
  from: string;
  to: string;
  label?: string;
}

export interface FlowVisual extends Described {
  kind: 'flow';
  nodes: VisualBox[];
  edges: VisualArrow[];
}

export type VisualEventState = 'done' | 'now' | 'next';

export interface TimelineVisual extends Described {
  kind: 'timeline';
  events: { when?: string; title: string; detail?: string; state?: VisualEventState }[];
}

export interface VisualInput {
  id: string;
  label: string;
  min: number;
  max: number;
  step: number;
  value: number;
  unit?: string;
}

export interface VisualOutput {
  label: string;
  formula: string;
  unit?: string;
  decimals?: number;
}

export interface CalculatorVisual extends Described {
  kind: 'calculator';
  inputs: VisualInput[];
  outputs: VisualOutput[];
}

export type Visual = ChartVisual | CompareVisual | FlowVisual | TimelineVisual | CalculatorVisual;

export type VisualKind = Visual['kind'];

/** What a block holds. */
export interface VisualReading {
  /** The visual, or `null` where the block has none that is known. */
  visual: Visual | null;
  /** The block was written to its end. */
  whole: boolean;
  /** The visual can be drawn: complete enough, of a version and a size this package draws. */
  drawable: boolean;
  title?: string;
  summary?: string;
  /** The page of a visual that the model draws itself. Only a host that isolates it may run it. */
  html?: string;
}

type Fields = Record<string, unknown>;

const isFields = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isDefined = <T>(value: T | null | undefined): value is T => value != null;

/** One line of plain text, or nothing. A number is a fine label. */
function textOf(value: unknown): string | undefined {
  if (typeof value === 'number') {
    return String(value);
  }
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  return text || undefined;
}

function numberOf(value: unknown): number | undefined {
  const number = typeof value === 'string' && value.trim() ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) ? number : undefined;
}

/** Each entry of a list that `read` makes something of. */
function listOf<T>(value: unknown, read: (fields: Fields, index: number) => T | undefined): T[] {
  return Array.isArray(value)
    ? value
        .map((entry, index) => (isFields(entry) ? read(entry, index) : undefined))
        .filter(isDefined)
    : [];
}

const textsOf = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((entry) => entry !== undefined).map((entry) => textOf(entry) ?? '')
    : [];

function seriesOf(fields: Fields, index: number): VisualSeries | undefined {
  if (!Array.isArray(fields.values)) {
    return undefined;
  }
  const from = numberOf(fields.projectedFrom);
  const values = fields.values.filter((value) => value !== undefined);
  return {
    name: textOf(fields.name) ?? '',
    values: values.map((value) => numberOf(value) ?? null),
    hidden: values.flatMap((value, at) => (isHidden(value) ? at : [])),
    projectedFrom: from !== undefined && from >= 0 ? Math.trunc(from) : undefined,
    color: COLORS.get(textOf(fields.color)?.toLowerCase() ?? '') ?? index % COLORS.size,
  };
}

function cellOf(value: unknown): VisualCell {
  return typeof value === 'boolean' || typeof value === 'number' ? value : (textOf(value) ?? null);
}

const BOX_TYPES: ReadonlySet<string> = new Set<VisualBoxType>(['start', 'step', 'decision', 'end']);
const isBoxType = (value: unknown): value is VisualBoxType =>
  typeof value === 'string' && BOX_TYPES.has(value);

const EVENT_STATES: ReadonlySet<string> = new Set<VisualEventState>(['done', 'now', 'next']);
const isEventState = (value: unknown): value is VisualEventState =>
  typeof value === 'string' && EVENT_STATES.has(value);

function boxOf(fields: Fields): VisualBox | undefined {
  const id = textOf(fields.id);
  const label = textOf(fields.label) ?? id;
  return id && label
    ? {
        id,
        label,
        detail: textOf(fields.detail),
        type: isBoxType(fields.type) ? fields.type : 'step',
      }
    : undefined;
}

function arrowOf(fields: Fields): VisualArrow | undefined {
  const from = textOf(fields.from);
  const to = textOf(fields.to);
  return from && to ? { from, to, label: textOf(fields.label) } : undefined;
}

function inputOf(fields: Fields): VisualInput | undefined {
  const id = textOf(fields.id);
  const label = textOf(fields.label) ?? id;
  const min = numberOf(fields.min) ?? 0;
  const max = numberOf(fields.max);
  if (!id || !label || max === undefined || max <= min) {
    return undefined;
  }
  const step = numberOf(fields.step);
  const value = numberOf(fields.value ?? min);
  /* Without the value it starts from, a result would be one that nobody wrote. */
  if (value === undefined) {
    return undefined;
  }
  return {
    id,
    label,
    min,
    max,
    step: step !== undefined && step > 0 && step <= max - min ? step : (max - min) / 100,
    value: Math.min(max, Math.max(min, value)),
    unit: textOf(fields.unit),
  };
}

function outputOf(fields: Fields): VisualOutput | undefined {
  const label = textOf(fields.label);
  const formula = textOf(fields.formula);
  if (!label || !formula) {
    return undefined;
  }
  const decimals = numberOf(fields.decimals);
  return {
    label,
    formula,
    unit: textOf(fields.unit),
    decimals: decimals === undefined ? undefined : Math.min(6, Math.max(0, Math.trunc(decimals))),
  };
}

function visualOf(fields: Fields, described: Described): Visual | null {
  switch (fields.kind) {
    case 'line':
    case 'area':
    case 'bar':
      return {
        ...described,
        kind: fields.kind,
        unit: textOf(fields.unit),
        x: textsOf(fields.x),
        series: listOf(fields.series, seriesOf),
      };
    case 'compare':
      return {
        ...described,
        kind: 'compare',
        options: listOf(fields.options, (option) => {
          const name = textOf(option.name);
          return name
            ? { name, note: textOf(option.note), recommended: option.recommended === true }
            : undefined;
        }),
        rows: listOf(fields.rows, (row) => {
          const label = textOf(row.label);
          return label && Array.isArray(row.values)
            ? { label, values: row.values.filter((cell) => cell !== undefined).map(cellOf) }
            : undefined;
        }),
      };
    case 'flow': {
      const nodes = [
        ...new Map(listOf(fields.nodes, boxOf).map((node) => [node.id, node])).values(),
      ];
      const ids = new Set(nodes.map((node) => node.id));
      return {
        ...described,
        kind: 'flow',
        nodes,
        /** An arrow from a box to itself says nothing a reader could follow. */
        edges: listOf(fields.edges, arrowOf).filter(
          ({ from, to }) => from !== to && ids.has(from) && ids.has(to),
        ),
      };
    }
    case 'timeline':
      return {
        ...described,
        kind: 'timeline',
        events: listOf(fields.events, (event) => {
          const title = textOf(event.title);
          return title
            ? {
                title,
                when: textOf(event.when),
                detail: textOf(event.detail),
                state: isEventState(event.state) ? event.state : undefined,
              }
            : undefined;
        }),
      };
    case 'calculator':
      return {
        ...described,
        kind: 'calculator',
        inputs: listOf(fields.inputs, inputOf),
        outputs: listOf(fields.outputs, outputOf),
      };
    default:
      return null;
  }
}

const within = (texts: (string | undefined)[], limit: number): boolean =>
  texts.every((text) => text === undefined || text.length <= limit);

/** There is enough of it to draw, and not too much. */
function isDrawable(visual: Visual, whole: boolean): boolean {
  const { label, title, summary, ...limits } = VISUAL_LIMITS;
  if (!within([visual.title], title) || !within([visual.summary], summary)) {
    return false;
  }
  switch (visual.kind) {
    case 'line':
    case 'area':
    case 'bar': {
      const { x, series, unit } = visual;
      return (
        x.length > 0 &&
        x.length <= limits.points &&
        series.length <= limits.series &&
        series.every(({ values }) => values.length <= x.length) &&
        series.some(({ values }) => values.some((value) => value != null)) &&
        within([unit, ...x, ...series.map(({ name }) => name)], label)
      );
    }
    case 'compare': {
      const { options, rows } = visual;
      const cells = rows.flatMap(({ values }) =>
        values.map((value) => (typeof value === 'string' ? value : undefined)),
      );
      return (
        options.length > 0 &&
        options.length <= limits.options &&
        rows.length > 0 &&
        rows.length <= limits.rows &&
        rows.every(({ values }) => values.length <= options.length) &&
        within(
          [
            ...options.flatMap(({ name, note }) => [name, note]),
            ...rows.map((row) => row.label),
            ...cells,
          ],
          label,
        )
      );
    }
    /** Its boxes find their places only once every arrow is there. */
    case 'flow': {
      const { nodes, edges } = visual;
      return (
        whole &&
        nodes.length > 0 &&
        nodes.length <= limits.boxes &&
        edges.length <= limits.arrows &&
        within(
          [
            ...nodes.flatMap((node) => [node.label, node.detail]),
            ...edges.map((edge) => edge.label),
          ],
          label,
        )
      );
    }
    /** How it lies, across or down, depends on how many events there are. */
    case 'timeline':
      return (
        whole &&
        visual.events.length > 0 &&
        visual.events.length <= limits.events &&
        within(
          visual.events.flatMap((event) => [event.title, event.when, event.detail]),
          label,
        )
      );
    case 'calculator': {
      const { inputs, outputs } = visual;
      const ids = inputs.map(({ id }) => id);
      return (
        whole &&
        inputs.length > 0 &&
        inputs.length <= limits.inputs &&
        outputs.length > 0 &&
        outputs.length <= limits.outputs &&
        outputs.every(
          ({ formula }) =>
            formula.length <= MAX_FORMULA_LENGTH && readFormula(formula, ids) !== null,
        ) &&
        within(
          [
            ...inputs.flatMap((input) => [input.label, input.unit]),
            ...outputs.flatMap((output) => [output.label, output.unit]),
          ],
          label,
        )
      );
    }
  }
}

/** One that the model draws itself: its HTML stands below the JSON. */
const CUSTOM_KIND = 'html';
/** Of a block that is too long, only this much is read: enough for the JSON above a page. */
const HEAD_LENGTH = 2_000;

/** Whether a page breaks off within a tag, a script or a style. */
const isCut = (html: string): boolean =>
  /<[a-z/!]/i.test(html.slice(html.lastIndexOf('>') + 1)) ||
  ['script', 'style'].some((name) => html.lastIndexOf(`<${name}`) > html.lastIndexOf(`</${name}`));

const NOTHING: VisualReading = { visual: null, whole: false, drawable: false };

/** Reads the text of a `visual` block, which may still be arriving. */
export function readVisual(source: string): VisualReading {
  const isLong = source.length > VISUAL_LIMITS.source;
  const { value, closed, rest } = readJson(isLong ? source.slice(0, HEAD_LENGTH) : source);
  if (!isFields(value)) {
    return { ...NOTHING, whole: isLong };
  }
  const described = { title: textOf(value.title), summary: textOf(value.summary) };
  const known = (numberOf(value.v) ?? VISUAL_VERSION) <= VISUAL_VERSION;
  const isCustom = known && value.kind === CUSTOM_KIND;
  if (isLong) {
    return { ...(isCustom && rest && described), ...NOTHING, whole: true };
  }
  if (isCustom) {
    const html = rest.trimEnd();
    return { ...described, ...NOTHING, html, whole: html !== '' && !isCut(html) };
  }
  const visual = known ? visualOf(value, described) : null;
  return {
    ...described,
    visual,
    whole: closed,
    drawable: visual !== null && isDrawable(visual, closed),
  };
}
