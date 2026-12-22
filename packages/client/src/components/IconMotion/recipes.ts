/** All parts share a clock and return to rest, even if the pointer stays on the control. */
interface Part {
  selector: string;
  frames: Keyframe[];
  origin?: string;
}

const p = (...indices: number[]) => indices.map((i) => `:scope > :nth-child(${i})`).join(', ');
const center = '12px 12px';

/** A window within the gesture, so one part can answer another without a separate timer. */
function pulse(selector: string, transform: string, origin?: string, [start, end] = [0, 1]): Part {
  return {
    selector,
    origin,
    frames: [
      { transform: 'none', offset: start },
      { transform, offset: start + (end - start) * 0.44 },
      { transform: 'none', offset: end },
    ],
  };
}

// The plugs pull together. Shorten the span of the cord by the same amount at each end.
const cable = [
  pulse(p(5, 6, 7), 'translateX(1.4px)'),
  pulse(p(3), 'scaleX(0.8)', center),
  pulse(p(1, 2, 4), 'translateX(-1.4px)'),
];

export const recipes: Readonly<Record<string, readonly Part[]>> = {
  'panel-left-open': [
    pulse(p(2), 'translateX(2px)'),
    pulse(p(3), 'translateX(1px)', undefined, [0.12, 1]),
  ],
  'panel-left-close': [
    pulse(p(2), 'translateX(-2px)'),
    pulse(p(3), 'translateX(-1px)', undefined, [0.12, 1]),
  ],
  'square-pen': [
    {
      selector: p(2),
      origin: '8px 16px',
      frames: [
        { transform: 'none' },
        { transform: 'translate(-1px, -1px) rotate(-5deg)' },
        { transform: 'translate(1.5px, 0.5px) rotate(4deg)' },
        { transform: 'none' },
      ],
    },
  ],
  search: [pulse(':scope > *', 'rotate(11deg)', '20px 20px')],
  store: [pulse(p(3), 'scaleX(0.56)', '9px 22px')],
  'messages-square': [
    pulse(p(1), 'scale(1.14)', '2px 15px', [0, 0.72]),
    pulse(p(2), 'scale(1.14)', '22px 22px', [0.28, 1]),
  ],
  folders: [pulse(p(1), 'skewX(-7deg) scaleY(0.86)', '6px 17px')],
  shapes: [
    pulse(p(2), 'translateY(-2px)', undefined, [0, 0.65]),
    pulse(p(1), 'translateY(-2px)', undefined, [0.18, 0.83]),
    pulse(p(3), 'translateY(-2px)', undefined, [0.35, 1]),
  ],
  bot: [pulse(p(5, 6), 'scaleY(0.16)', '12px 14px', [0.12, 0.84])],
  blocks: [
    pulse(p(2), 'translateY(3px)', undefined, [0, 0.8]),
    pulse(p(1), 'scaleY(0.92)', '10px 22px', [0.24, 1]),
  ],
  workflow: [
    pulse(p(1), 'scale(1.25)', '7px 7px', [0, 0.7]),
    pulse(p(3), 'scale(1.25)', '17px 17px', [0.3, 1]),
  ],
  'book-open': [pulse(':scope > path', 'rotate(-8deg)', '12px 21px')],
  bookmark: [pulse(p(1), 'scaleY(0.84)', '12px 3px')],
  // Move the middle slider with both halves of its track anchored to the outer edges.
  'sliders-horizontal': [
    pulse(p(3), 'scaleX(0.67)', '21px 12px'),
    pulse(p(4), 'scaleX(1.6)', '3px 12px'),
    pulse(p(8), 'translateX(3px)'),
  ],
  cable,
  'chart-no-axes-column': [
    pulse(p(3), 'scaleY(1.5)', '6px 20px', [0, 0.64]),
    pulse(p(2), 'scaleY(1.16)', '12px 20px', [0.18, 0.82]),
    pulse(p(1), 'scaleY(1.3)', '18px 20px', [0.36, 1]),
  ],
  'arrow-right-to-line': [pulse(p(1, 2), 'scaleX(0.8)', '3px 12px')],

  usage: [pulse(':scope > svg > circle', 'scale(0.86)', '10px 10px')],
  avatar: [pulse(p(1), 'translateY(-1px) scale(1.06)')],
  'circle-question-mark': [
    pulse(p(2), 'translateY(-1.5px)'),
    pulse(p(3), 'translateY(-2px)', undefined, [0.2, 1]),
  ],
  files: [pulse(p(1, 2), 'rotate(10deg)', '7px 18px')],
  'custom-gear': [pulse(':scope > path', 'rotate(-24deg)', center)],
  'log-out': [pulse(p(1, 2), 'translateX(-2.5px) scale(0.9)', '9px 12px')],
  'life-buoy': [pulse(':scope > *', 'scaleY(0.84) rotate(-8deg)', center)],
  keyboard: [pulse(p(7), 'translateY(1.75px)', undefined, [0, 0.8])],
  scale: [pulse(p(1, 2, 5), 'translateY(-2px)')],
  'shield-check': [pulse(p(1), 'scale(0.87)', center)],
};
