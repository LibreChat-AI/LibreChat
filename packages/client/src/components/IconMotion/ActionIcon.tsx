import {
  Cable,
  Folders,
  BookOpen,
  Workflow,
  createLucideIcon,
  ChartNoAxesColumn,
} from 'lucide-react';
import type { ComponentPropsWithoutRef, ReactElement } from 'react';
import type { LucideIcon, IconNode } from 'lucide-react';

type Props = ComponentPropsWithoutRef<LucideIcon> & { icon: LucideIcon; motionEnabled?: boolean };

const path = (key: string, d: string, attrs: Record<string, string> = {}): IconNode[number] => [
  'path',
  { key, d, ...attrs },
];

const box = (key: string, x: string, y: string): IconNode[number] => [
  'rect',
  { key, x, y, width: '8', height: '8', rx: '2' },
];

/** A dash just longer than the line, so rounding cannot shorten its tip at rest. */
const drawn = { pathLength: '100', strokeDasharray: '101 300' };
/** Bars share one 16 unit line; the offset sets each height. */
const bar = (offset: string) => ({ strokeDasharray: '16 60', strokeDashoffset: offset });
/** The length of one half of the MCP cord. */
const cord = { strokeDasharray: `${5.5 + 7.5 + Math.PI * 3.5} 60` };
const butt = { strokeLinecap: 'butt' };
const cover = (side: 'start' | 'end') => ({ 'data-part': `cover-${side}` });
const edge = (side: 'start' | 'end') => ({ 'data-part': `edge-${side}` });

interface Drawing {
  motion: string;
  name: string;
  nodes: IconNode;
  /** Built on first use: nothing from `lucide-react` is called while the module loads. */
  icon?: LucideIcon;
}

/**
 * The same artwork as the Lucide icon, cut into the parts its recipe moves. Each keeps the Lucide
 * name in its class and selects its recipe by `data-icon-motion`, so a plain Lucide copy of the
 * same glyph stays still.
 */
const drawings = new Map<LucideIcon, Drawing>([
  [
    Folders,
    {
      motion: 'projects',
      name: 'folders',
      nodes: [
        path(
          'front',
          'M20 17a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3.9a2 2 0 0 1-1.69-.9l-.81-1.2a2 2 0 0 0-1.67-.9H8a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2Z',
        ),
        path('side', 'M4 21a2 2 0 0 1-2-2V8', drawn),
        path('base', 'M4 21h14', drawn),
      ],
    },
  ],
  [
    Workflow,
    {
      motion: 'automations',
      name: 'workflow',
      nodes: [
        box('first', '3', '3'),
        box('second', '13', '13'),
        path('down', 'M7 11v4', butt),
        path('turn', 'M7 15a2 2 0 0 0 2 2'),
        path('across', 'M9 17h4', butt),
      ],
    },
  ],
  [
    ChartNoAxesColumn,
    {
      motion: 'insights',
      name: 'chart-no-axes-column',
      nodes: [
        path('low', 'M6 20V4', bar('10')),
        path('tall', 'M12 20V4', bar('0')),
        path('mid', 'M18 20V4', bar('6')),
      ],
    },
  ],
  [
    BookOpen,
    {
      motion: 'prompts',
      name: 'book-open',
      nodes: [
        path('spine', 'M12 7v14'),
        path('head-start', 'M3 3H8a4 4 0 0 1 4 4', cover('start')),
        path('foot-start', 'M3 18H9a3 3 0 0 1 3 3', cover('start')),
        path('side-start', 'M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1', edge('start')),
        path('head-end', 'M21 3H16a4 4 0 0 0-4 4', cover('end')),
        path('foot-end', 'M21 18H15a3 3 0 0 0-3 3', cover('end')),
        path('side-end', 'M21 18a1 1 0 0 0 1-1V4a1 1 0 0 0-1-1', edge('end')),
      ],
    },
  ],
  [
    Cable,
    {
      motion: 'mcp',
      name: 'cable',
      nodes: [
        path('low-body', 'M17 19a1 1 0 0 1-1-1v-2a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2a1 1 0 0 1-1 1z'),
        path('low-left', 'M17 21v-2'),
        path('low-right', 'M21 21v-2'),
        path('high-left', 'M3 5V3'),
        path('high-right', 'M7 5V3'),
        path('high-body', 'M4 10a2 2 0 0 1-2-2V6a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2a2 2 0 0 1-2 2z'),
        path('cord-high', 'M12 12v5.5a3.5 3.5 0 0 1-7 0V10', cord),
        path('cord-low', 'M12 12V6.5a3.5 3.5 0 0 1 7 0V14', cord),
      ],
    },
  ],
]);

/** Renders an icon with the parts its movement needs; other icons pass through. */
export function ActionIcon({ icon, motionEnabled = true, ...props }: Props): ReactElement {
  const drawing = motionEnabled ? drawings.get(icon) : undefined;
  const Icon = drawing ? (drawing.icon ??= createLucideIcon(drawing.name, drawing.nodes)) : icon;
  return <Icon {...props} data-icon-motion={motionEnabled ? drawing?.motion : 'off'} />;
}
