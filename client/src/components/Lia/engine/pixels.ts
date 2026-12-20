/**
 * Lia's palette. These are brand art colors drawn into a canvas, like the pixels of a logo,
 * so they are fixed values rather than theme roles: Lia looks the same in every theme, apart from
 * the light rim the engine adds on dark pages.
 */
export const C = {
  O: '#0b1e17',
  W: '#ffffff',
  SHADE: '#e8ebe8',
  RED: '#c4272d',
  AGAL: '#111111',
  AGAL_HI: '#454545',
  SCREEN: '#0d1914',
  MINT: '#5ee0a0',
  GREEN: '#005430',
  LED: '#b7903b',
} as const;

export type Ctx = CanvasRenderingContext2D;
export type Palette = Readonly<Record<string, string>>;
export type Rows = readonly string[];

export function rect(c: Ctx, x: number, y: number, w: number, h: number, color: string) {
  c.fillStyle = color;
  c.fillRect(x, y, w, h);
}

/** Draws a sprite given as rows of characters; `.` is transparent, other characters index `pal`. */
export function sprite(c: Ctx, rows: Rows, x0: number, y0: number, pal: Palette, flip = false) {
  for (let y = 0; y < rows.length; y++) {
    const row = rows[y];
    const n = row.length;
    for (let x = 0; x < n; x++) {
      const color = pal[row[x]];
      if (color) {
        rect(c, x0 + (flip ? n - 1 - x : x), y0 + y, 1, 1, color);
      }
    }
  }
}

/** A Bresenham line drawn with a square brush `size` pixels wide. */
export function line(
  c: Ctx,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  color: string,
  size = 1,
) {
  const r = size >> 1;
  let x0 = Math.round(ax);
  let y0 = Math.round(ay);
  const x1 = Math.round(bx);
  const y1 = Math.round(by);
  const dx = Math.abs(x1 - x0);
  const dy = -Math.abs(y1 - y0);
  const sx = x0 < x1 ? 1 : -1;
  const sy = y0 < y1 ? 1 : -1;
  let err = dx + dy;
  for (let i = 0; i < 400; i++) {
    rect(c, x0 - r, y0 - r, size, size, color);
    if (x0 === x1 && y0 === y1) {
      return;
    }
    const e2 = 2 * err;
    if (e2 >= dy) {
      err += dy;
      x0 += sx;
    }
    if (e2 <= dx) {
      err += dx;
      y0 += sy;
    }
  }
}

/** The empty pixels that touch a painted one, read from a w x h canvas's RGBA data. */
export function edges(data: Uint8ClampedArray, w: number, h: number) {
  const solid = (x: number, y: number) =>
    x >= 0 && y >= 0 && x < w && y < h && data[(y * w + x) * 4 + 3] > 0;
  const out: Array<[number, number]> = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (
        !solid(x, y) &&
        (solid(x - 1, y) || solid(x + 1, y) || solid(x, y - 1) || solid(x, y + 1))
      ) {
        out.push([x, y]);
      }
    }
  }
  return out;
}

/** Deterministic pseudo-random value in [0, 1) for an integer seed. */
export function hash(n: number) {
  let x = Math.imul((n | 0) ^ 0x9e3779b9, 0x85ebca6b);
  x ^= x >>> 13;
  x = Math.imul(x, 0xc2b2ae35);
  x ^= x >>> 16;
  return (x >>> 0) / 4294967296;
}

export const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
export const easeOut = (p: number) => 1 - (1 - p) * (1 - p);
/** Two-state square wave: 0 or 1, switching every `ms`. */
export const toggle = (t: number, ms: number) => Math.floor(t / ms) % 2;
