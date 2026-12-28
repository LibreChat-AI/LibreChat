import { getMessageRowWidthClass } from '../../messages/width';
import { NAV_CLEARANCE } from '../rows';

/** The rail's box reaches 4.75rem in; a centered column meets it once the list is narrower than
 *  the column's cap plus twice that, less the 0.5rem scrollbar gutter. */
const REACH_REM = 9;
const SIZES: Record<string, number> = { '3xl': 48, '4xl': 56 };
/** Leaves out every parallel lane that has another lane between it and the rail. */
const LAST_LANE = 'not-in-[[data-fold-column]:not(:last-child)]';

/** The cap in rem that `getMessageRowWidthClass` gives a row kind at one breakpoint. */
function cap(classes: string, breakpoint: 'md' | 'xl'): number {
  const match = classes.match(new RegExp(`${breakpoint}:max-w-(?:\\[(\\d+)rem\\]|(\\w+))`));
  if (match == null) {
    throw new Error(`No ${breakpoint} cap in "${classes}"`);
  }
  return match[1] != null ? Number(match[1]) : SIZES[match[2]];
}

/** The list width in rem under which a class of the clearance applies to one row kind. */
function threshold(
  classes: string,
  utility: 'pe-17' | 'me-17',
  breakpoint: 'md' | 'xl',
  marker?: string,
): number {
  const lead = breakpoint === 'md' ? 'md:max-xl' : 'xl';
  const scope = marker == null ? '' : `_\\.${marker}`;
  const pattern = new RegExp(
    `^${lead}:in-\\[\\[data-message-nav\\]${scope}\\]:@max-\\[(\\d+)rem\\]:${utility}$`,
  );
  const match = classes
    .split(' ')
    .map((value) => value.replace(`:${LAST_LANE}`, '').match(pattern))
    .find((value) => value != null);
  if (match == null) {
    throw new Error(`No ${breakpoint} threshold for ${marker ?? 'default'} rows in "${classes}"`);
  }
  return Number(match[1]);
}

describe('NAV_CLEARANCE', () => {
  const kinds = [
    { name: 'default', options: {}, marker: undefined },
    { name: 'parallel lanes', options: { hasParallelContent: true }, marker: 'nav-lanes' },
  ];

  it.each(kinds)('turns on $name rows exactly where the column meets the rail', (kind) => {
    const widths = getMessageRowWidthClass(kind.options);
    for (const breakpoint of ['md', 'xl'] as const) {
      const expected = cap(widths, breakpoint) + REACH_REM;
      expect(threshold(NAV_CLEARANCE.pad, 'pe-17', breakpoint, kind.marker)).toBe(expected);
      expect(threshold(NAV_CLEARANCE.edge, 'me-17', breakpoint, kind.marker)).toBe(expected);
    }
  });

  it('marks each kind its thresholds key off, and leaves the default column unmarked', () => {
    expect(getMessageRowWidthClass()).not.toMatch(/nav-/);
    expect(getMessageRowWidthClass({ hasParallelContent: true })).toContain('nav-lanes');
    expect(getMessageRowWidthClass({ fullWidth: true, hasParallelContent: true })).toContain(
      'nav-full',
    );
  });

  it('clears full-width rows at every width from md up, since they have no cap', () => {
    expect(getMessageRowWidthClass({ fullWidth: true })).toContain('max-w-full');
    expect(NAV_CLEARANCE.pad.split(' ')).toContain(
      `md:in-[[data-message-nav]_.nav-full]:${LAST_LANE}:pe-17`,
    );
    expect(NAV_CLEARANCE.edge.split(' ')).toContain(
      `md:in-[[data-message-nav]_.nav-full]:${LAST_LANE}:me-17`,
    );
  });

  it('never applies in a parallel lane that another lane keeps away from the rail', () => {
    for (const value of `${NAV_CLEARANCE.pad} ${NAV_CLEARANCE.edge}`.split(' ')) {
      expect(value).toContain(`:${LAST_LANE}:`);
    }
  });

  it('gives pad and edge the same gate', () => {
    expect(NAV_CLEARANCE.pad.replace(/pe-17/g, 'me-17')).toBe(NAV_CLEARANCE.edge);
  });
});
