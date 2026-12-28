import type { TArtifactElement } from 'librechat-data-provider';
import type { Marked, MarkLink } from '../bridge';
import type { Box, Look, Scroll } from './model';

/** A page that is busy, or keeps its scripts from answering, still can be drawn on. */
const PATIENCE_MS = 2_000;

export interface Place {
  index: number;
  label: string;
}

export interface Answer extends Look {
  /** Left out by a page that cannot say it. */
  scroll?: Scroll;
  /** The place that was asked for, once it is in view. */
  at?: readonly [number, number];
  places: Place[];
  /** A picture or a text, which has no script of ours: it answers nothing, and is not scrolled. */
  isPlain: boolean;
}

export type Question =
  | { ask: 'start' | 'places' }
  | { ask: 'look'; x: number; y: number; width: number; height: number }
  | { ask: 'show'; index: number };

const isNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);
const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');

function readElement(value: unknown): TArtifactElement | undefined {
  if (typeof value !== 'object' || value === null || !('name' in value)) {
    return undefined;
  }
  const name = textOf(value.name);
  const text = 'text' in value ? textOf(value.text) : '';
  return name ? { name, ...(text && { text }) } : undefined;
}

const readList = (value: unknown): TArtifactElement[] =>
  Array.isArray(value) ? value.map(readElement).filter((entry) => entry !== undefined) : [];

function readScroll({ page, part }: NonNullable<Marked['params']>): Scroll | undefined {
  return isNumber(page) && isNumber(part) ? { page, part } : undefined;
}

/** What arrives was written by a page we do not control, so every field is checked. */
function readAnswer(params: NonNullable<Marked['params']>): Answer {
  const { x, y } = params;
  const element = readElement(params.element);
  return {
    element,
    inside: readList(params.inside),
    isInPart: params.isInPart === true,
    isFixed: params.isFixed === true,
    isPlain: params.isPlain === true,
    scroll: readScroll(params),
    ...(isNumber(x) && isNumber(y) && x >= 0 && x <= 1 && y >= 0 && y <= 1 && { at: [x, y] }),
    places: readList(params.places).map(({ name, text }, index) => ({
      index,
      label: text ?? name,
    })),
  };
}

export interface MarkedPage {
  /** Answers with null where the page does not. */
  ask: (question: Question) => Promise<Answer | null>;
  /** Scrolls what is at a point, by pixels. */
  scroll: (x: number, y: number, by: number) => void;
  close: () => void;
}

export const lookAt = ([x, y, width, height]: Box): Question => ({
  ask: 'look',
  x,
  y,
  width,
  height,
});

/** Asks the page what it has at a place. `onScroll` gets null while the page moves. */
export function openPage(link: MarkLink, onScroll: (scroll: Scroll | null) => void): MarkedPage {
  const waiting = new Map<number, (answer: Answer | null) => void>();
  let last = 0;
  const unlisten = link.listen(({ id, params }) => {
    if (!params) {
      return;
    }
    if (typeof id === 'number') {
      waiting.get(id)?.(readAnswer(params));
      return;
    }
    const scroll = params.isMoving === true ? null : readScroll(params);
    if (scroll !== undefined) {
      onScroll(scroll);
    }
  });
  return {
    ask: (question) =>
      new Promise((resolve) => {
        const id = ++last;
        const settle = (answer: Answer | null) => {
          window.clearTimeout(timer);
          waiting.delete(id);
          resolve(answer);
        };
        const timer = window.setTimeout(() => settle(null), PATIENCE_MS);
        waiting.set(id, settle);
        link.send({ id, params: { ...question } });
      }),
    scroll: (x, y, by) => link.send({ params: { ask: 'scroll', x, y, by } }),
    close: () => {
      unlisten();
      waiting.forEach((settle) => settle(null));
    },
  };
}
