/**
 * pdf.js names these classes while it loads and uses them only to draw. Import this first where
 * its optional canvas package is not installed.
 */
class Unavailable {}

for (const name of ['DOMMatrix', 'ImageData', 'Path2D']) {
  if (!(name in globalThis)) {
    Object.defineProperty(globalThis, name, { value: Unavailable });
  }
}

export {};
