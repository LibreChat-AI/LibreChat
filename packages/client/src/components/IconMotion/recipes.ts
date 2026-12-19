/** Timelines operate on canonical SVG parts, never the containing control. */
export interface Part {
  selector: string;
  frames: Keyframe[];
  origin?: string;
  duration?: number;
  /** A complete turn can finish at the resting appearance with a different transform value. */
  endsAtRest?: boolean;
}
const p = (index: number): string => `:scope > :nth-child(${index})`;

// The account and Help menus' glyphs. Status glyphs, model-provider artwork and chevrons stay static.
export const recipes: Readonly<Record<string, readonly Part[]>> = {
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
};
