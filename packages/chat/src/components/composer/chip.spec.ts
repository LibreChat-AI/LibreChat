import { composerChipClasses } from './chip';

describe('composerChipClasses', () => {
  it('dims a disabled menu row with the shared ink recipe', () => {
    const { chipMenuItemClasses } = composerChipClasses();
    const classes = chipMenuItemClasses(true);

    expect(classes).toContain('aria-disabled:opacity-50');
    expect(classes).toContain('theme-disabled:opacity-100');
    expect(classes).toContain('bg-surface-active-alt');
    expect(classes).toContain('motion-reduce:transition-none');
    expect(classes).toContain('motion-reduce:duration-0');
    expect(chipMenuItemClasses()).not.toContain('bg-surface-active-alt');
  });

  it('anchors chip menus to popover transform-origin with RTL fallback and ease-out motion', () => {
    const { chipMenuClasses } = composerChipClasses();
    const tokens = chipMenuClasses.split(/\s+/);

    expect(tokens).toContain('origin-[var(--popover-transform-origin,bottom_left)]');
    expect(tokens).toContain('rtl:origin-[var(--popover-transform-origin,bottom_right)]');
    expect(tokens).toContain('transition-[opacity,scale,translate]');
    expect(tokens).toContain('duration-150');
    expect(tokens).toContain('data-[leave]:duration-125');
    expect(tokens).toContain('ease-[cubic-bezier(0.23,1,0.32,1)]');
    expect(tokens).toContain('motion-reduce:transition-none');
    expect(tokens).toContain('motion-reduce:duration-0');
    expect(tokens).toContain('data-[leave]:pointer-events-none');
    expect(tokens).not.toContain('origin-bottom-left');
    expect(tokens).not.toContain('transition');
    expect(tokens).not.toContain('data-[leave]:ease-in');
  });
});
