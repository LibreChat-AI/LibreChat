/** Timelines operate on canonical SVG parts, never the containing control. */
export interface Part {
  selector: string;
  frames: Keyframe[];
  origin?: string;
  duration?: number;
  /** A complete turn can finish at the resting appearance with a different transform value. */
  endsAtRest?: boolean;
}
const pose = (selector: string, transforms: string[], origin = '12px 12px'): Part => ({
  selector,
  origin,
  frames: transforms.map((transform) => ({ transform })),
});
const ink = (selector: string, values: number[]): Part => ({
  selector,
  frames: values.map((opacity) => ({ opacity })),
});
const pen = (selector: string): Part =>
  pose(
    selector,
    ['none', 'translate(-1px, 1px) rotate(-9deg)', 'translate(3px, 1px) rotate(-9deg)', 'none'],
    '9px 16px',
  );
const lift = (selector: string): Part =>
  pose(selector, ['none', 'translateY(-2.5px)', 'translateY(-1px)']);
const turn = (selector: string, degrees: number, origin?: string): Part =>
  pose(selector, ['rotate(0deg)', `rotate(${degrees}deg)`], origin);
const p = (index: number): string => `:scope > :nth-child(${index})`;
// Native easing sampled from the supplied spring (stiffness 250, damping 25, mass 1).
const foldersSpring =
  'linear(0, 0.0874, 0.2704, 0.4703, 0.647, 0.7853, 0.884, 0.9486, 0.9871, 1.0073, 1.0157, 1.0173, 1.0153, 1.012, 1.0086, 1.0056, 1.0034, 1.0018, 1.0007, 1.0001, 1)';
// MorphIcon merges the Copy paths. Moving only the front sheet's coordinates keeps
// its Copy-to-Check state morph intact while the rear sheet stays anchored.
const copySheet = (x: number, y: number): string =>
  `path("M${x + 2} ${y}H${x + 12}A2 2 0 0 1 ${x + 14} ${y + 2}V${y + 12}A2 2 0 0 1 ${x + 12} ${y + 14}H${x + 2}A2 2 0 0 1 ${x} ${y + 12}V${y + 2}A2 2 0 0 1 ${x + 2} ${y}Z M4 16C2.9 16 2 15.1 2 14V4C2 2.9 2.9 2 4 2H14C15.1 2 16 2.9 16 4")`;

// Explicit families only. Status glyphs, model-provider artwork and chevrons stay static.
export const recipes: Readonly<Record<string, readonly Part[]>> = {
  writing: [
    pen(p(2)),
    {
      selector: '[data-part="ink"]',
      origin: '8px 17px',
      duration: 720,
      frames: [
        { opacity: 0, transform: 'scaleX(0)', offset: 0 },
        { opacity: 1, transform: 'scaleX(0)', offset: 0.3 },
        { opacity: 1, transform: 'scaleX(1)', offset: 0.72 },
        { opacity: 0, transform: 'scaleX(0)', offset: 1 },
      ],
    },
  ],
  'square-pen': [pen(p(2))],
  'notebook-pen': [pen(p(6)), ink(`${p(2)}, ${p(3)}`, [1, 0.65, 1])],
  pencil: [pen(':scope > path')],
  pen: [pen(':scope > path')],
  'custom-edit': [
    {
      selector: '[data-part="pencil"]',
      origin: '5px 19px',
      duration: 820,
      frames: [
        { transform: 'none', offset: 0 },
        { transform: 'rotate(-6deg)', offset: 0.24 },
        { transform: 'translateX(2px) rotate(-6deg)', offset: 0.68 },
        { transform: 'none', offset: 1 },
      ],
    },
    {
      selector: '[data-part="writing"]',
      origin: '4px 21px',
      duration: 820,
      frames: [
        { opacity: 0, transform: 'scaleX(0)', offset: 0 },
        { opacity: 0, transform: 'scaleX(0)', offset: 0.2 },
        { opacity: 0.8, transform: 'scaleX(0.1)', offset: 0.32 },
        { opacity: 0.8, transform: 'scaleX(1)', offset: 0.72 },
        { opacity: 0, transform: 'scaleX(1)', offset: 0.92 },
        { opacity: 0, transform: 'scaleX(0)', offset: 1 },
      ],
    },
  ],
  'custom-volume': [
    {
      selector: '[data-part="near-wave"]',
      origin: '13px 12px',
      duration: 820,
      frames: [
        { transform: 'none', opacity: 1, offset: 0 },
        { transform: 'translateX(-0.6px) scaleY(0.85)', opacity: 0.4, offset: 0.18 },
        { transform: 'translateX(0.5px) scaleY(1.1)', opacity: 1, offset: 0.52 },
        { transform: 'none', opacity: 1, offset: 1 },
      ],
    },
    {
      selector: '[data-part="far-wave"]',
      origin: '13px 12px',
      duration: 820,
      frames: [
        { transform: 'none', opacity: 1, offset: 0 },
        { transform: 'none', opacity: 1, offset: 0.12 },
        { transform: 'translateX(-0.8px) scaleY(0.85)', opacity: 0.35, offset: 0.34 },
        { transform: 'scaleY(1.08)', opacity: 1, offset: 0.72 },
        { transform: 'none', opacity: 1, offset: 1 },
      ],
    },
  ],
  search: [
    pose(':scope > circle', [
      'none',
      'translate(-1px, -1px) scale(1.08)',
      'translate(1px, 0px) scale(1.08)',
      'none',
    ]),
    pose(':scope > path', [
      'none',
      'translate(-0.5px, -0.5px) rotate(5deg)',
      'translate(0.5px, 0px) rotate(-3deg)',
      'none',
    ]),
  ],
  bot: [
    {
      selector: `${p(5)}, ${p(6)}`,
      origin: '12px 14px',
      duration: 720,
      frames: [
        { transform: 'none', offset: 0 },
        { transform: 'translateX(1.6px)', offset: 0.3 },
        { transform: 'translateX(1.6px)', offset: 0.48 },
        { transform: 'translateX(1.6px) scaleY(0.12)', offset: 0.6 },
        { transform: 'translateX(1.6px)', offset: 0.72 },
        { transform: 'none', offset: 1 },
      ],
    },
    pose(p(1), ['none', 'rotate(12deg)', 'none'], '12px 8px'),
  ],
  brain: [
    {
      selector: p(2),
      duration: 960,
      frames: [
        { d: 'path("M15 13A4.17 4.17 0 0 1 12 9A4.17 4.17 0 0 1 9 13")', offset: 0 },
        { d: 'path("M15.8 12.7A4.7 4.7 0 0 1 12 8A4.7 4.7 0 0 1 8.2 12.7")', offset: 0.42 },
        { d: 'path("M15 13A4.17 4.17 0 0 1 12 9A4.17 4.17 0 0 1 9 13")', offset: 1 },
      ],
    },
    {
      selector: p(3),
      duration: 960,
      frames: [
        { d: 'path("M17.598 6.5A3 3 0 1 0 12 5A3 3 0 1 0 6.402 6.5")', offset: 0 },
        { d: 'path("M17.598 6.5A3.25 3.25 0 1 0 12 5A3.25 3.25 0 1 0 6.402 6.5")', offset: 0.46 },
        { d: 'path("M17.598 6.5A3 3 0 1 0 12 5A3 3 0 1 0 6.402 6.5")', offset: 1 },
      ],
    },
    {
      selector: p(6),
      duration: 960,
      frames: [
        { d: 'path("M19.967 17.483A4 4 0 1 1 12 18A4 4 0 1 1 4.033 17.483")', offset: 0 },
        {
          d: 'path("M19.967 17.483A4.12 4.12 0 1 1 12 18A4.12 4.12 0 1 1 4.033 17.483")',
          offset: 0.54,
        },
        { d: 'path("M19.967 17.483A4 4 0 1 1 12 18A4 4 0 1 1 4.033 17.483")', offset: 1 },
      ],
    },
  ],
  mcp: [
    {
      selector: '[data-part="socket"]',
      duration: 1100,
      frames: [
        { transform: 'translate(0px, 0px)', offset: 0 },
        { transform: 'translate(7px, -7px)', offset: 0.38 },
        { transform: 'translate(7px, -7px)', offset: 0.48 },
        { transform: 'translate(0px, 0px)', offset: 1 },
      ],
    },
    {
      selector: '[data-part="link"]',
      duration: 1100,
      frames: [
        { transform: 'translate(0px, 0px)', offset: 0 },
        { transform: 'translate(-7px, 7px)', offset: 0.38 },
        { transform: 'translate(-7px, 7px)', offset: 0.48 },
        { transform: 'translate(0px, 0px)', offset: 1 },
      ],
    },
  ],
  'brain-circuit': [
    ink(':scope > circle', [1, 0.4, 1]),
    ink(':scope > path:last-child', [1, 1, 0.5, 1]),
  ],
  'messages-square': [
    pose(p(1), ['none', 'translate(-1.6px, -1.6px) rotate(-5deg)', 'none']),
    pose(p(2), ['none', 'none', 'translate(1.3px, 1.3px) rotate(5deg)', 'none']),
  ],
  'message-square': [pose(':scope > path', ['none', 'skewY(-3deg)', 'none'], '4px 18px')],
  'scroll-text': [
    pose(p(2), ['scaleX(1)', 'scaleX(0.15)', 'scaleX(1)', 'scaleX(1)'], '10px 8px'),
    pose(p(1), ['scaleX(1)', 'scaleX(1)', 'scaleX(0.15)', 'scaleX(1)'], '10px 12px'),
  ],
  'calendar-clock': [
    {
      ...turn(p(1), 180, '16px 16.2px'),
      duration: 1100,
    },
  ],
  'chart-no-axes-column-increasing': [
    pose(p(1), ['scaleY(1)', 'scaleY(0.65)', 'scaleY(1)'], '12px 20px'),
    pose(p(2), ['scaleY(1)', 'scaleY(0.8)', 'scaleY(1)'], '12px 20px'),
  ],
  'chart-column': [
    pose(p(2), ['scaleY(1)', 'scaleY(0.6)', 'scaleY(1)'], '18px 17px'),
    pose(p(3), ['scaleY(1)', 'scaleY(0.8)', 'scaleY(1)'], '13px 17px'),
    pose(p(4), ['scaleY(1)', 'scaleY(1.3)', 'scaleY(1)'], '8px 17px'),
  ],
  bookmark: [
    {
      selector: ':scope > path',
      origin: '12px 3px',
      duration: 720,
      frames: [
        { transform: 'scaleY(1)', offset: 0 },
        { transform: 'scaleY(0.84)', offset: 0.36 },
        { transform: 'scaleY(1.05)', offset: 0.76 },
        { transform: 'scaleY(1)', offset: 1 },
      ],
    },
  ],
  'sliders-horizontal': [
    pose(p(7), ['none', 'translateX(-3px)', 'none']),
    pose(p(1), ['scaleX(1)', 'scaleX(1.4286)', 'scaleX(1)'], '21px 4px'),
    pose(p(2), ['scaleX(1)', 'scaleX(0.5714)', 'scaleX(1)'], '3px 4px'),
    pose(p(8), ['none', 'translateX(4px)', 'none']),
    pose(p(3), ['scaleX(1)', 'scaleX(0.5556)', 'scaleX(1)'], '21px 12px'),
    pose(p(4), ['scaleX(1)', 'scaleX(1.8)', 'scaleX(1)'], '3px 12px'),
    pose(p(9), ['none', 'translateX(-2px)', 'none']),
    pose(p(5), ['scaleX(1)', 'scaleX(1.4)', 'scaleX(1)'], '21px 20px'),
    pose(p(6), ['scaleX(1)', 'scaleX(0.7778)', 'scaleX(1)'], '3px 20px'),
  ],
  // One shot: slide out on the owner's spring, then spring back so the icon ends as it rests.
  folders: [
    {
      selector: p(1),
      duration: 1000,
      frames: [
        { transform: 'translate(0px, 0px)', easing: foldersSpring },
        { transform: 'translate(-2px, 2px)', easing: foldersSpring },
        { transform: 'translate(0px, 0px)' },
      ],
    },
    {
      selector: p(2),
      origin: '10px 14.5px',
      duration: 1000,
      frames: [
        { transform: 'translate(0px, 0px) scale(1)', opacity: 1, easing: foldersSpring },
        { transform: 'translate(2px, -2px) scale(0.9)', opacity: 0, easing: foldersSpring },
        { transform: 'translate(0px, 0px) scale(1)', opacity: 1 },
      ],
    },
  ],
  // A relay: the first node hands off, the connector dims while the signal crosses, the second node takes it.
  workflow: [
    {
      selector: p(1),
      origin: '7px 7px',
      duration: 640,
      frames: [
        { transform: 'scale(1)', offset: 0 },
        { transform: 'scale(0.9)', offset: 0.2 },
        { transform: 'scale(1)', offset: 0.5 },
        { transform: 'scale(1)', offset: 1 },
      ],
    },
    {
      selector: p(2),
      duration: 640,
      frames: [
        { opacity: 1, offset: 0 },
        { opacity: 0.3, offset: 0.3 },
        { opacity: 1, offset: 0.7 },
        { opacity: 1, offset: 1 },
      ],
    },
    {
      selector: p(3),
      origin: '17px 17px',
      duration: 640,
      frames: [
        { transform: 'scale(1)', offset: 0 },
        { transform: 'scale(1)', offset: 0.3 },
        { transform: 'scale(0.9)', offset: 0.5 },
        { transform: 'scale(1)', offset: 0.8 },
        { transform: 'scale(1)', offset: 1 },
      ],
    },
  ],
  'folder-plus': [
    pose(':scope > path:not(:first-child)', ['none', 'scale(0.8)', 'none'], '12px 13px'),
  ],
  'folder-input': [pose(':scope > path:not(:first-child)', ['none', 'translateX(-1px)', 'none'])],
  'folder-x': [ink(':scope > path:not(:first-child)', [1, 0.5, 1])],
  'layout-grid': ['6.5px 6.5px', '17.5px 6.5px', '17.5px 17.5px', '6.5px 17.5px'].map(
    (origin, index): Part => ({
      selector: p(index + 1),
      origin,
      duration: 960,
      endsAtRest: true,
      frames: [
        { transform: 'rotate(0deg)', offset: 0 },
        { transform: 'rotate(0deg)', offset: 0.02 + index * 0.08 },
        { transform: 'rotate(90deg)', offset: 0.68 + index * 0.08 },
        { transform: 'rotate(90deg)', offset: 1 },
      ],
    }),
  ),
  'hat-glasses': [
    {
      selector: `${p(2)}, ${p(3)}`,
      origin: '12px 11px',
      duration: 960,
      frames: [
        { transform: 'none', offset: 0 },
        { transform: 'translateY(0.8px) rotate(-7deg)', offset: 0.38 },
        { transform: 'translateY(0.8px) rotate(-7deg)', offset: 0.56 },
        { transform: 'none', offset: 1 },
      ],
    },
    {
      selector: p(5),
      origin: '7px 18px',
      duration: 960,
      frames: [
        { transform: 'none', offset: 0 },
        { transform: 'none', offset: 0.32 },
        { transform: 'scaleY(0.2)', offset: 0.5 },
        { transform: 'none', offset: 0.72 },
        { transform: 'none', offset: 1 },
      ],
    },
  ],
  'panel-left-close': [pose(p(2), ['none', 'translateX(-1px)'])],
  'panel-left-open': [pose(p(2), ['none', 'translateX(1px)'])],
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
      origin: '11.5px 12.5px',
      duration: 950,
      frames: [
        { transform: 'scale(1)', opacity: 1, offset: 0 },
        { transform: 'scale(0.82)', opacity: 0.55, offset: 0.28 },
        { transform: 'scale(1.06)', opacity: 1, offset: 0.82 },
        { transform: 'scale(1)', opacity: 1, offset: 1 },
      ],
    },
  ],
  archive: [
    {
      selector: ':scope > rect',
      origin: '3px 8px',
      duration: 1000,
      frames: [
        { transform: 'rotate(0deg)', offset: 0 },
        { transform: 'rotate(-5deg)', offset: 0.38 },
        { transform: 'rotate(-5deg)', offset: 0.52 },
        { transform: 'rotate(0deg)', offset: 1 },
      ],
    },
  ],
  'archive-restore': [
    lift(':scope > rect'),
    pose(`${p(4)}, ${p(5)}`, ['none', 'translateY(-1px)', 'none']),
  ],
  keyboard: [`${p(6)}, ${p(8)}`, `${p(1)}, ${p(2)}`, `${p(3)}, ${p(4)}, ${p(5)}`, p(7)].map(
    (selector, index): Part => ({
      selector,
      duration: 1100,
      frames: [
        { transform: 'none', opacity: 1, offset: 0 },
        { transform: 'none', opacity: 1, offset: 0.04 + index * 0.14 },
        { transform: 'translateY(0.65px)', opacity: 0.6, offset: 0.18 + index * 0.14 },
        { transform: 'none', opacity: 1, offset: 0.36 + index * 0.14 },
        { transform: 'none', opacity: 1, offset: 1 },
      ],
    }),
  ),
  settings: [turn(':scope > path', 24)],
  'custom-gear': [
    {
      selector: ':scope > path',
      origin: '12px 12px',
      duration: 1000,
      endsAtRest: true,
      frames: [
        { transform: 'rotate(0deg)', easing: 'cubic-bezier(0.45, 0, 0.2, 1)' },
        { transform: 'rotate(60deg)' },
      ],
    },
  ],
  'settings-2': [pose(':scope > path', ['none', 'translateX(1px)', 'none'])],
  bell: [
    pose(
      ':scope > path:last-child',
      ['rotate(0deg)', 'rotate(-9deg)', 'rotate(4deg)', 'rotate(0deg)'],
      '12px 3px',
    ),
    pose(':scope > path:first-child', ['none', 'translateX(0.5px)', 'translateX(-0.5px)', 'none']),
  ],
  mic: [pose(':scope > rect', ['none', 'translateY(-1px)', 'none']), ink(p(2), [1, 0.5, 1])],
  'audio-lines': [
    pose(':scope > path:nth-child(odd)', ['scaleY(1)', 'scaleY(0.65)', 'scaleY(1)']),
    pose(':scope > path:nth-child(even)', ['scaleY(1)', 'scaleY(1.1)', 'scaleY(1)']),
  ],
  copy: [
    pose(':scope > rect', ['none', 'translate(-2px, -2px) rotate(-4deg)', 'none']),
    ink(':scope > path', [1, 0.65, 1]),
  ],
  'copy-compound': [
    {
      selector: ':scope > path',
      duration: 820,
      frames: [
        { d: copySheet(8, 8), offset: 0 },
        { d: copySheet(9, 7), offset: 0.42 },
        { d: copySheet(9, 7), offset: 0.58 },
        { d: copySheet(8, 8), offset: 1 },
      ],
    },
  ],
  download: [pose(`${p(1)}, ${p(3)}`, ['none', 'translateY(1.5px)', 'none'])],
  upload: [pose(`${p(1)}, ${p(2)}`, ['none', 'translateY(-2.5px)', 'none'])],
  'share-2': [
    ink(':scope > line', [1, 0.4, 1]),
    pose(':scope > circle:first-child', ['none', 'translateY(-0.6px)', 'none']),
    pose(':scope > circle:nth-child(3)', ['none', 'translateY(0.6px)', 'none']),
  ],
  'external-link': [pose(`${p(1)}, ${p(2)}`, ['none', 'translate(0.8px, -0.8px)', 'none'])],
  'trash-2': [
    pose(
      `${p(4)}, ${p(5)}`,
      ['none', 'translateY(-2px) rotate(-12deg)', 'translateY(-1px) rotate(-8deg)'],
      '5px 6px',
    ),
  ],
  trash: [lift(':scope > path:first-child')],
  pin: [pose(':scope > path:last-child', ['none', 'translateY(-1px)', 'none'])],
  'pin-off': [ink(':scope > path:last-child', [1, 0.5, 1])],
  'list-filter': [
    pose(':scope > path:nth-child(2)', ['none', 'translateX(1px)', 'none']),
    pose(':scope > path:nth-child(3)', ['none', 'translateX(-1px)', 'none']),
  ],
  mail: [pose(':scope > path', ['none', 'scaleY(0.85)', 'none'], '12px 6px')],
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
  'arrow-right-to-line': [pose(`${p(1)}, ${p(2)}`, ['none', 'translateX(1px)', 'none'])],
  'git-fork': [
    { ...pose(p(2), ['none', 'translate(-1px, -0.5px)', 'none']), duration: 820 },
    { ...pose(p(3), ['none', 'translate(1px, -0.5px)', 'none']), duration: 820 },
    {
      selector: p(4),
      duration: 820,
      frames: [
        { d: 'path("M18 9V11C18 11.6 17.6 12 17 12H7C6.4 12 6 11.6 6 11V9")' },
        { d: 'path("M19 8.5V11C19 12.1 18.1 13 17 13H7C5.9 13 5 12.1 5 11V8.5")' },
        { d: 'path("M18 9V11C18 11.6 17.6 12 17 12H7C6.4 12 6 11.6 6 11V9")' },
      ],
    },
    {
      selector: p(5),
      origin: '12px 15px',
      duration: 820,
      frames: [
        { transform: 'scaleY(1)' },
        { transform: 'scaleY(0.6667)' },
        { transform: 'scaleY(1)' },
      ],
    },
  ],
  'refresh-cw': [turn(':scope > path', 120)],
  'custom-regenerate': [
    {
      selector: ':scope > path',
      origin: '12px 12px',
      duration: 950,
      endsAtRest: true,
      frames: [
        { transform: 'rotate(0deg)', easing: 'cubic-bezier(0.45, 0, 0.2, 1)' },
        { transform: 'rotate(180deg)' },
      ],
    },
  ],
  'custom-continue': [
    pose(':scope > polygon:first-child', ['none', 'translateX(-0.8px)', 'none']),
    pose(':scope > polygon:last-child', ['none', 'none', 'translateX(-0.8px)', 'none']),
  ],
  'custom-send': [pose(':scope > path', ['none', 'translateY(1px)', 'translateY(-2px)'])],
  send: [pose(':scope > path', ['none', 'translate(-0.4px, 0.4px)', 'translate(0.8px, -0.8px)'])],
  'thumbs-up': [
    {
      ...pose(':scope > path:first-child', ['none', 'rotate(-8deg)', 'none'], '5px 19px'),
      duration: 780,
    },
  ],
  'thumbs-down': [
    {
      ...pose(':scope > path:first-child', ['none', 'rotate(8deg)', 'none'], '19px 5px'),
      duration: 780,
    },
  ],
  'file-plus': [pose(':scope > path:last-child', ['none', 'scale(0.85)', 'none'])],
  'file-text': [ink(':scope > path:not(:first-child)', [1, 0.6, 1])],
  files: [
    {
      selector: `${p(1)}, ${p(2)}`,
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
      endsAtRest: true,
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
  'circle-plus': [turn(':scope > path', 90)],
  plus: [turn(':scope > path', 90)],
  x: [pose(':scope > path', ['none', 'scale(0.9)', 'none'])],
};
