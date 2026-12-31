import { layout } from 'dagre-d3-es/src/dagre/index.js';
import { Graph } from 'dagre-d3-es/src/graphlib/index.js';
import type { VisualBox } from '../../core/visual/format';
import type { FlowVisual } from '../../core/visual';

export interface Point {
  x: number;
  y: number;
}

export interface PlacedBox extends VisualBox, Point {
  width: number;
  height: number;
  /** The label and the detail, broken into lines that fit. */
  lines: string[];
  more: string[];
}

export interface PlacedArrow {
  path: string;
  label?: Point & { text: string };
}

export interface Placed {
  width: number;
  height: number;
  boxes: PlacedBox[];
  arrows: PlacedArrow[];
}

/** The width of a text in pixels. */
export type Measure = (text: string, size: number, weight: number) => number;

export const LABEL = 14;
export const DETAIL = 12;
export const LABEL_LINE = 18;
export const DETAIL_LINE = 15;
const PAD_X = 14;
const PAD_Y = 10;
/** How far apart the lines are that share one side of a box. */
const SPREAD = 11;

function wrap(text: string, max: number, widthOf: (text: string) => number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    const next = line ? `${line} ${word}` : word;
    if (line && widthOf(next) > max) {
      lines.push(line);
      line = word;
    } else {
      line = next;
    }
    /** A word that is wider than a box, or a script without spaces, is cut where it has to be. */
    while (widthOf(line) > max && line.length > 1) {
      let fit = line.length - 1;
      while (fit > 1 && widthOf(line.slice(0, fit)) > max) {
        fit--;
      }
      lines.push(line.slice(0, fit));
      line = line.slice(fit);
    }
  }
  return line ? [...lines, line] : lines;
}

function boxOf(node: VisualBox, max: number, measure: Measure) {
  const lines = wrap(node.label, max, (text) => measure(text, LABEL, 500));
  const more = node.detail ? wrap(node.detail, max, (text) => measure(text, DETAIL, 400)) : [];
  const widest = Math.max(
    ...lines.map((line) => measure(line, LABEL, 500)),
    ...more.map((line) => measure(line, DETAIL, 400)),
  );
  return {
    ...node,
    lines,
    more,
    width: Math.ceil(widest) + 2 * PAD_X,
    height:
      lines.length * LABEL_LINE + (more.length > 0 ? more.length * DETAIL_LINE + 3 : 0) + 2 * PAD_Y,
  };
}

interface Way {
  from: PlacedBox;
  to: PlacedBox;
  /** The places dagre leads it through between the two boxes. */
  through: Point[];
  text?: string;
  label: Point;
  labelWidth: number;
}

/**
 * Every arrow leaves and enters at the side it is heading for and runs through its places in
 * curves. Arrows on the same side of a box stand apart, in the order of where they go, and the line
 * stops on both sides of its label, so it needs no patch in the color of the page behind it.
 */
function drawArrows(ways: Way[], across: boolean): PlacedArrow[] {
  const main = (point: Point) => (across ? point.x : point.y);
  const side = (point: Point) => (across ? point.y : point.x);
  const at = (along: number, beside: number): Point =>
    across ? { x: along, y: beside } : { x: beside, y: along };
  const depth = (box: PlacedBox) => (across ? box.width : box.height);
  const breadth = (box: PlacedBox) => (across ? box.height : box.width);

  const sides = new Map<string, { way: Way; toward: number }[]>();
  const endOf = (box: PlacedBox, next: Point) => (main(next) >= main(box) ? 1 : -1);
  const ends = ways.map((way) => {
    const first = way.through[0] ?? way.to;
    const last = way.through[way.through.length - 1] ?? way.from;
    return [
      { box: way.from, next: first, facing: endOf(way.from, first) },
      { box: way.to, next: last, facing: endOf(way.to, last) },
    ] as const;
  });
  ends.forEach((pair, index) =>
    pair.forEach(({ box, next, facing }) => {
      const key = `${facing}${box.id}`;
      sides.set(key, [...(sides.get(key) ?? []), { way: ways[index], toward: side(next) }]);
    }),
  );
  sides.forEach((list) => list.sort((a, b) => a.toward - b.toward));

  const portOf = (way: Way, { box, facing }: (typeof ends)[number][number], gap: number) => {
    const list = sides.get(`${facing}${box.id}`) ?? [];
    const spread = Math.min(SPREAD, (breadth(box) - 14) / list.length);
    const order = list.findIndex((entry) => entry.way === way) - (list.length - 1) / 2;
    return at(main(box) + facing * (depth(box) / 2 + gap), side(box) + order * spread);
  };
  const curve = (from: Point, to: Point) => {
    const half = (main(from) + main(to)) / 2;
    const a = at(half, side(from));
    const b = at(half, side(to));
    return `C${a.x} ${a.y} ${b.x} ${b.y} ${to.x} ${to.y}`;
  };

  return ways.map((way, index) => {
    const [out, into] = ends[index];
    const start = portOf(way, out, 0);
    const end = portOf(way, into, 1);
    const half = (across ? way.labelWidth : LABEL_LINE) / 2;
    const heading = main(end) >= main(start) ? 1 : -1;
    let path = `M${start.x} ${start.y}`;
    let before = start;
    for (const point of way.through) {
      const labeled = way.text && point.x === way.label.x && point.y === way.label.y;
      const stop = labeled ? at(main(point) - heading * half, side(point)) : point;
      path += curve(before, stop);
      before = stop;
      if (labeled) {
        before = at(main(point) + heading * half, side(point));
        path += `M${before.x} ${before.y}`;
      }
    }
    return {
      path: path + curve(before, end),
      label: way.text ? { ...way.label, text: way.text } : undefined,
    };
  });
}

function place(visual: FlowVisual, across: boolean, max: number, measure: Measure): Placed {
  const graph = new Graph({ multigraph: true });
  graph.setGraph({
    rankdir: across ? 'LR' : 'TB',
    nodesep: across ? 24 : 30,
    ranksep: across ? 46 : 38,
    marginx: 1,
    marginy: 1,
  });
  graph.setDefaultEdgeLabel(() => ({}));
  const boxes = visual.nodes.map((node) => boxOf(node, max, measure));
  boxes.forEach(({ id, width, height }) => graph.setNode(id, { width, height }));
  visual.edges.forEach(({ from, to, label }, index) => {
    const width = label ? Math.ceil(measure(label, DETAIL, 400)) + 10 : 0;
    const size = { width, height: label ? LABEL_LINE : 0, labelpos: 'c' };
    graph.setEdge(from, to, size, String(index));
  });
  layout(graph, {});

  const placed = new Map(
    boxes.map((box): [string, PlacedBox] => {
      const { x, y } = graph.node(box.id);
      return [box.id, { ...box, x, y }];
    }),
  );
  const ways = visual.edges.flatMap(({ from, to, label }, index): Way[] => {
    const edge = graph.edge(from, to, String(index));
    const source = placed.get(from);
    const target = placed.get(to);
    if (!edge || !source || !target) {
      return [];
    }
    const { points, x, y, width } = edge;
    return [
      {
        from: source,
        to: target,
        through: points.slice(1, -1),
        text: label,
        label: { x, y },
        labelWidth: width,
      },
    ];
  });
  const { width = 0, height = 0 } = graph.graph();
  return { width, height, boxes: [...placed.values()], arrows: drawArrows(ways, across) };
}

/** Places a flow from left to right where it fits, and from top to bottom where it does not. */
export function placeFlow(visual: FlowVisual, width: number, measure: Measure): Placed {
  const across = place(visual, true, 128, measure);
  return across.width <= width
    ? across
    : place(visual, false, Math.max(72, Math.min(170, width / 2 - 50)), measure);
}
