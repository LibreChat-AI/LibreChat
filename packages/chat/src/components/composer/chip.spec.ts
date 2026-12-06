import { composerChipClasses } from './chip';

describe('composerChipClasses', () => {
  it('replaces the control recipe height, gap, and type on the rail pill', () => {
    const { chipClasses } = composerChipClasses();

    expect(chipClasses).toContain('h-8');
    expect(chipClasses).toContain('gap-1.5');
    expect(chipClasses).toContain('text-xs');
    expect(chipClasses).not.toContain('h-theme-control');
    expect(chipClasses).not.toContain('gap-theme-control-gap');
    expect(chipClasses).not.toContain('text-sm');
    expect(chipClasses).toContain('rounded-theme-control-round');
  });

  it('keeps a read-only chip quiet by replacing the pressable border and fill', () => {
    const { infoChipClasses } = composerChipClasses();

    expect(infoChipClasses).toContain('border-transparent');
    expect(infoChipClasses).toContain('bg-surface-tertiary');
    expect(infoChipClasses).toContain('text-text-secondary');
    expect(infoChipClasses).toContain('hover:bg-surface-tertiary');
    expect(infoChipClasses).not.toContain('border-border-medium');
    expect(infoChipClasses).not.toContain('bg-transparent');
    expect(infoChipClasses).not.toContain('text-text-primary');
    expect(infoChipClasses).not.toContain('hover:bg-surface-hover');
  });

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
