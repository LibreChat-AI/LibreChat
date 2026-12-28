/**
 * Timelines operate on canonical SVG parts, never the containing control.
 *
 * The New chat, Chats, Projects, Agents, Skills and Bookmarks movements follow lucide-animated
 * (https://github.com/pqoqubbw/icons), Copyright (c) 2024-2026 pqoqubbw, MIT License.
 */
export interface Part {
  selector: string;
  frames: Keyframe[];
  duration: number;
  delay?: number;
  origin?: string;
  /** The last frame is a pose that stays as long as the pointer does; leaving springs back. */
  held?: boolean;
  /** Plays to its end even when the pointer leaves first, instead of running backwards. */
  once?: boolean;
}

const p = (...indices: number[]): string =>
  indices.map((i) => `:scope > :nth-child(${i})`).join(', ');
const part = (name: string): string => `[data-part="${name}"]`;

// Native easing sampled from a spring (stiffness 250, damping 25, mass 1).
const spring =
  'linear(0, 0.0874, 0.2704, 0.4703, 0.647, 0.7853, 0.884, 0.9486, 0.9871, 1.0073, 1.0157, 1.0173, 1.0153, 1.012, 1.0086, 1.0056, 1.0034, 1.0018, 1.0007, 1.0001, 1)';
const inOut = 'cubic-bezier(0.42, 0, 0.58, 1)';
const out = 'cubic-bezier(0, 0, 0.58, 1)';
const still = 'matrix(1, 0, 0, 1, 0, 0)';

/** A sidebar movement that plays once and ends at rest. */
function play(
  selector: string,
  transforms: string[],
  { easing = inOut, ...timing }: Pick<Part, 'duration' | 'delay' | 'origin'> & { easing?: string },
): Part {
  return {
    selector,
    once: true,
    ...timing,
    frames: transforms.map((transform) => ({ transform, easing })),
  };
}

/** From rest to a pose that lasts as long as the hover. */
function hold(selector: string, rest: Keyframe, pose: Keyframe, origin?: string): Part {
  return {
    selector,
    origin,
    held: true,
    duration: 600,
    frames: [{ ...rest, easing: spring }, pose],
  };
}

const move = (selector: string, pose: string, origin?: string): Part =>
  hold(selector, { transform: still }, { transform: pose }, origin);

const dash = (selector: string, rest: number, pose: number): Part =>
  hold(selector, { strokeDashoffset: rest }, { strokeDashoffset: pose });

/** A short answer from one part, which runs backwards when the pointer leaves early. */
function pulse(selector: string, transform: string, origin?: string, [start, end] = [0, 1]): Part {
  return {
    selector,
    origin,
    duration: 360,
    frames: [
      { transform: 'none', offset: start },
      { transform, offset: start + (end - start) * 0.44 },
      { transform: 'none', offset: end },
    ],
  };
}

const sway = [
  'rotate(0deg) scale(1)',
  'rotate(-7deg) scale(1.05)',
  'rotate(7deg) scale(1.05)',
  'rotate(0deg) scale(1)',
];
const bob = (height: number): string[] => [
  'translateY(0px)',
  `translateY(${height}px)`,
  'translateY(0px)',
];

// Explicit families only. Status glyphs, model-provider artwork and chevrons stay static.
export const recipes: Readonly<Record<string, readonly Part[]>> = {
  'square-pen': [
    play(
      p(2),
      [
        'translate(0px, 0px)',
        'translate(-1.6px, 2.2px)',
        'translate(1.8px, -1.4px)',
        'translate(0px, 0px)',
      ],
      { duration: 800 },
    ),
  ],
  'messages-square': [
    play(p(1), sway, { duration: 500, origin: '8px 7px' }),
    play(p(2), sway, { duration: 500, delay: 90, origin: '16px 15px' }),
  ],
  projects: [
    move(p(1), 'translate(-2px, 2px)'),
    /** The back sheet only shortens: it stays in view beside the front one. */
    dash(p(2, 3), 0, 19),
  ],
  bot: [
    play(p(5, 6), ['scaleY(1)', 'scaleY(0.3)', 'scaleY(1)'], {
      duration: 500,
      delay: 100,
      origin: '12px 14px',
    }),
  ],
  blocks: [move(p(2), 'translate(-4px, 4px)')],
  automations: [
    move(p(1), 'matrix(1, 0, 0, 1, -1.2, -1.2)'),
    move(p(2), 'matrix(1, 0, 0, 1, 1.2, 1.2)'),
    move(p(3), 'matrix(1, 0, 0, 1.6, -1.2, -1.2)', '7px 11px'),
    move(p(4), 'matrix(1, 0, 0, 1, -1.2, 1.2)'),
    move(p(5), 'matrix(1.6, 0, 0, 1, -1.2, 1.2)', '9px 17px'),
  ],
  // The second and third bars trade heights.
  insights: [dash(p(2), 0, 6), dash(p(3), 6, 0)],
  // The covers narrow toward the spine while the outer edges follow them.
  prompts: [
    move(part('cover-start'), 'matrix(0.7, 0, 0, 1, 0, 0)', '12px 12px'),
    move(part('edge-start'), 'matrix(1, 0, 0, 1, 2.7, 0)'),
    move(part('cover-end'), 'matrix(0.7, 0, 0, 1, 0, 0)', '12px 12px'),
    move(part('edge-end'), 'matrix(1, 0, 0, 1, -2.7, 0)'),
  ],
  bookmark: [
    play(
      p(1),
      ['scale(1, 1)', 'scale(0.95, 1.12)', 'scale(1.05, 0.94)', 'scale(0.98, 1.03)', 'scale(1, 1)'],
      { duration: 600, origin: '12px 12px', easing: out },
    ),
  ],
  // The plugs pass each other while the cord draws back by the same length at each end.
  mcp: [
    move(p(1, 2, 3), 'matrix(1, 0, 0, 1, 0, -3.5)'),
    move(p(4, 5, 6), 'matrix(1, 0, 0, 1, 0, 3.5)'),
    dash(p(7, 8), 0, 3.5),
  ],
  store: [
    play(p(2, 3), bob(-2.6), { duration: 480 }),
    play(p(1, 4, 5), bob(-3.6), { duration: 480, delay: 50 }),
  ],
  // The triangle and square turn onto their own shape, so they end as they rest.
  shapes: [
    play(p(1), ['rotate(0deg)', 'rotate(120deg)'], {
      duration: 700,
      origin: '12px 7.7px',
      easing: spring,
    }),
    play(p(2), ['rotate(0deg)', 'rotate(90deg)'], {
      duration: 700,
      origin: '6.5px 17.5px',
      easing: spring,
    }),
    play(p(3), bob(-1.6), { duration: 500, delay: 100 }),
  ],

  'panel-left-open': [
    pulse(p(2), 'translateX(2px)'),
    pulse(p(3), 'translateX(1px)', undefined, [0.12, 1]),
  ],
  'panel-left-close': [
    pulse(p(2), 'translateX(-2px)'),
    pulse(p(3), 'translateX(-1px)', undefined, [0.12, 1]),
  ],
  'arrow-right-to-line': [pulse(p(1, 2), 'scaleX(0.8)', '3px 12px')],
  search: [pulse(':scope > *', 'rotate(11deg)', '20px 20px')],
  // Move the middle slider with both halves of its track anchored to the outer edges.
  'sliders-horizontal': [
    pulse(p(3), 'scaleX(0.67)', '21px 12px'),
    pulse(p(4), 'scaleX(1.6)', '3px 12px'),
    pulse(p(8), 'translateX(3px)'),
  ],

  'circle-question-mark': [
    {
      selector: p(2),
      origin: '12px 13px',
      duration: 1000,
      frames: [
        { transform: 'none', offset: 0 },
        { transform: 'translateY(-0.5px) rotate(-10deg)', offset: 0.36 },
        { transform: 'translateY(-0.5px) rotate(-10deg)', offset: 0.5 },
        { transform: 'none', offset: 1 },
      ],
    },
    {
      selector: p(3),
      duration: 1000,
      frames: [
        { transform: 'none', offset: 0 },
        { transform: 'none', offset: 0.14 },
        { transform: 'translateY(-0.55px)', offset: 0.44 },
        { transform: 'none', offset: 0.86 },
        { transform: 'none', offset: 1 },
      ],
    },
  ],
  'shield-check': [
    {
      selector: ':scope > path:last-child',
      origin: '11px 14px',
      duration: 800,
      frames: [
        { transform: 'rotate(0deg)', offset: 0 },
        { transform: 'rotate(-16deg)', offset: 0.35 },
        { transform: 'rotate(8deg)', offset: 0.7 },
        { transform: 'rotate(0deg)', offset: 1 },
      ],
    },
  ],
  keyboard: [p(6, 8), p(1, 2), p(3, 4, 5), p(7)].map(
    (selector, index): Part => ({
      selector,
      duration: 1100,
      frames: [
        { transform: 'none', offset: 0 },
        { transform: 'none', offset: 0.04 + index * 0.14 },
        { transform: 'translateY(1.3px)', offset: 0.18 + index * 0.14 },
        { transform: 'none', offset: 0.36 + index * 0.14 },
        { transform: 'none', offset: 1 },
      ],
    }),
  ),
  'custom-gear': [
    {
      selector: ':scope > path',
      origin: '12px 12px',
      duration: 1000,
      frames: [
        { transform: 'rotate(0deg)', easing: 'cubic-bezier(0.45, 0, 0.2, 1)' },
        { transform: 'rotate(60deg)' },
      ],
    },
  ],
  'log-out': [
    {
      selector: p(1),
      duration: 950,
      frames: [
        { transform: 'translateX(0px)', offset: 0 },
        { transform: 'translateX(1.5px)', offset: 0.4 },
        { transform: 'translateX(1.5px)', offset: 0.54 },
        { transform: 'translateX(0px)', offset: 1 },
      ],
    },
    {
      selector: p(2),
      origin: '9px 12px',
      duration: 950,
      frames: [
        { transform: 'scaleX(1)', offset: 0 },
        { transform: 'scaleX(1.125)', offset: 0.4 },
        { transform: 'scaleX(1.125)', offset: 0.54 },
        { transform: 'scaleX(1)', offset: 1 },
      ],
    },
  ],
  files: [
    {
      selector: p(1, 2),
      origin: '13.5px 10px',
      duration: 1000,
      frames: [
        { transform: 'none', offset: 0 },
        { transform: 'translate(1px, -0.2px) rotate(3deg)', offset: 0.38 },
        { transform: 'translate(1px, -0.2px) rotate(3deg)', offset: 0.52 },
        { transform: 'none', offset: 1 },
      ],
    },
    {
      selector: p(3),
      duration: 1000,
      frames: [
        { transform: 'none', offset: 0 },
        { transform: 'translate(-0.6px, 0.4px)', offset: 0.38 },
        { transform: 'translate(-0.6px, 0.4px)', offset: 0.52 },
        { transform: 'none', offset: 1 },
      ],
    },
  ],
  'life-buoy': [
    {
      selector: ':scope > path',
      origin: '12px 12px',
      duration: 1000,
      frames: [
        { transform: 'rotate(0deg)', easing: 'cubic-bezier(0.45, 0, 0.2, 1)' },
        { transform: 'rotate(90deg)' },
      ],
    },
  ],
  scale: [
    {
      selector: p(5),
      origin: '12px 5px',
      duration: 1100,
      frames: [
        { transform: 'rotate(0deg)', offset: 0 },
        { transform: 'rotate(6deg)', offset: 0.4 },
        { transform: 'rotate(6deg)', offset: 0.5 },
        { transform: 'rotate(0deg)', offset: 1 },
      ],
    },
    // Pan translations follow their suspension points around the beam's pivot.
    ...['translate(-0.3519px, 0.7153px)', 'translate(-0.2752px, -0.7481px)'].map(
      (transform, index): Part => ({
        selector: p(index + 1),
        duration: 1100,
        frames: [
          { transform: 'translate(0px, 0px)', offset: 0 },
          { transform, offset: 0.4 },
          { transform, offset: 0.5 },
          { transform: 'translate(0px, 0px)', offset: 1 },
        ],
      }),
    ),
  ],
};
