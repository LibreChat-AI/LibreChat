// Pure helpers for the extra icon sets next to Tabler: Lucide (ISC, https://lucide.dev) and
// Phosphor Icons (MIT, https://phosphoricons.com). No file access here, so it is unit-testable.

export const ICON_SETS = {
  lucide: ['lucide', 'lu'],
  ph: ['ph', 'phosphor'],
};

const PREFIX = new RegExp(
  `^(${Object.values(ICON_SETS).flat().join('|')})[:/ _-]`,
);

const slug = (value) =>
  String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^a-z0-9-]/g, '');

/**
 * Splits `lucide:rocket`, `ph-rocket` and similar into a set id and a kebab-case name. Names
 * without a set prefix return `set: null` (the caller tries Tabler first, then the others).
 * @returns {{ set: 'lucide' | 'ph' | null, name: string }}
 */
export function splitIconName(raw) {
  const text = String(raw ?? '').trim().toLowerCase();
  const match = PREFIX.exec(text);
  if (match) {
    const set = Object.keys(ICON_SETS).find((id) => ICON_SETS[id].includes(match[1]));
    return { set, name: slug(text.slice(match[0].length)) };
  }
  return { set: null, name: slug(text) };
}

/** The key under which a non-Tabler icon is stored in the composition's icon map. */
export const iconKey = (set, name) => `${set}:${name}`;

const ATTR = /([a-zA-Z-:]+)="([^"]*)"/g;
const SHAPE = /<(path|circle|rect|line|polyline|polygon|ellipse)\b([^>]*?)\/?>/g;
const KEEP = new Set(['d', 'cx', 'cy', 'r', 'x', 'y', 'width', 'height', 'x1', 'y1', 'x2', 'y2', 'points', 'rx', 'ry']);

/**
 * A Phosphor SVG (viewBox 256, filled shapes) as icon nodes for a 24 unit, stroke based icon:
 * every shape is scaled down and filled with `currentColor` and no stroke.
 * @returns {Array<[string, Record<string, string>]>}
 */
export function phosphorNodes(svg) {
  const nodes = [];
  for (const shape of String(svg).matchAll(SHAPE)) {
    const attrs = {};
    for (const attr of shape[2].matchAll(ATTR)) {
      if (KEEP.has(attr[1])) {
        attrs[attr[1]] = attr[2];
      }
    }
    if (Object.keys(attrs).length) {
      nodes.push([shape[1], { ...attrs, transform: `scale(${24 / 256})`, fill: 'currentColor', stroke: 'none' }]);
    }
  }
  return nodes;
}
