import type { DiffLine, ParsedDiff } from '@librechat/chat/components';

/** What a restore writes back: name, description, settings and instructions. */
export type Content = {
  name: string;
  description: string;
  body: string;
  frontmatter?: object;
  alwaysApply?: boolean;
};

/** One text per side, settings as `key: value` lines in a stable order, so every part a restore
 *  would change shows in the comparison. */
export const text = ({ name, description, body, frontmatter = {}, alwaysApply = false }: Content) =>
  [
    `name: ${name}`,
    `description: ${description}`,
    `always-apply: ${alwaysApply}`,
    ...Object.entries(frontmatter)
      .filter(([key]) => key !== 'name' && key !== 'description')
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => `${key}: ${JSON.stringify(value)}`),
    '',
    body,
  ].join('\n');

/** Unchanged lines kept on each side of the change, as a unified diff keeps them. */
const CONTEXT = 3;

const rows = (type: DiffLine['type'], lines: string[]): DiffLine[] =>
  lines.map((line) => ({ type, text: line }));

/**
 * How `before` became `after`, in the shape `DiffView` draws. What lies between the lines both
 * texts begin with and the lines both end with counts as changed, which is what one targeted edit
 * looks like. A text edited in two places far apart shows everything between them.
 */
export default function diff(before: string, after: string): ParsedDiff {
  const from = before.split('\n');
  const to = after.split('\n');
  let head = 0;
  while (head < from.length && head < to.length && from[head] === to[head]) {
    head += 1;
  }
  let tail = 0;
  while (
    tail < from.length - head &&
    tail < to.length - head &&
    from[from.length - 1 - tail] === to[to.length - 1 - tail]
  ) {
    tail += 1;
  }
  const removed = from.slice(head, from.length - tail);
  const added = to.slice(head, to.length - tail);
  const end = from.length - tail;
  return {
    lines: [
      ...rows('context', from.slice(Math.max(0, head - CONTEXT), head)),
      ...rows('del', removed),
      ...rows('add', added),
      ...rows('context', from.slice(end, end + CONTEXT)),
    ],
    additions: added.length,
    deletions: removed.length,
    hasLineNumbers: false,
  };
}

/** The file a skill's changes are shown against: the whole skill is its SKILL.md. */
export const FILE = 'SKILL.md';
