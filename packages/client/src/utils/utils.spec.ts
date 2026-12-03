import { cn } from './utils';

describe('cn', () => {
  it.each(['rounded-2xl', 'rounded-3xl', 'rounded-[12px]', 'rounded-full', 'rounded-lg'])(
    'treats the theme button corner as a radius that a later %s replaces',
    (radius) => {
      expect(cn('rounded-button', radius)).toBe(radius);
    },
  );

  it('lets the theme button corner replace an earlier radius', () => {
    expect(cn('rounded-lg', 'rounded-button')).toBe('rounded-button');
  });

  it('keeps the theme button corner when nothing conflicts with it', () => {
    expect(cn('rounded-button', 'h-12 w-full')).toBe('rounded-button h-12 w-full');
  });
});
