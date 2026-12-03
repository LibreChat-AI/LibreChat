import {
  composerControlClasses,
  composerSubmitClasses,
  composerSurfaceClasses,
  composerSurfaceShadow,
} from './composer';

describe('composerSurfaceClasses', () => {
  it('draws the composer surface from semantic roles', () => {
    const classes = composerSurfaceClasses();

    expect(classes).toContain('border-border-light');
    expect(classes).toContain('bg-surface-chat');
    expect(classes).toContain('text-text-primary');
  });
});

describe('composerSurfaceShadow', () => {
  it('draws the focused border from the focus role', () => {
    expect(composerSurfaceShadow.focused).toContain('border-border-focus');
    expect(composerSurfaceShadow.within).toContain('focus-within:border-border-focus');
    expect(composerSurfaceShadow.blurred).not.toContain('border-border-focus');
  });
});

describe('composerSubmitClasses', () => {
  it('owns the send/stop geometry from the shared tokens', () => {
    const classes = composerSubmitClasses();

    expect(classes).toContain('size-theme-control');
    expect(classes).toContain('rounded-theme-control-round');
    expect(classes).toContain('p-theme-compact');
  });

  it('floors the tap target wherever touch is reachable, and centers the icon', () => {
    const classes = composerSubmitClasses();

    expect(classes).toContain('touch:size-theme-control-touch');
    expect(classes).toContain('items-center');
    expect(classes).toContain('justify-center');
  });

  it('draws its fill and disabled state from semantic roles', () => {
    const classes = composerSubmitClasses();

    expect(classes).toContain('bg-composer-submit');
    expect(classes).toContain('text-text-on-accent');
    /** Disabled falls back to the neutral fill it always had, so a brand theme
     *  reads "not ready" in grey rather than as a faded accent. */
    expect(classes).toContain('disabled:bg-text-primary');
    expect(classes).toContain('disabled:text-text-secondary');
    /* The icon carries its own on-accent colour, which matches the light
       disabled fill in dark mode; it must invert like the pre-accent icon did. */
    expect(classes).toContain('[&:disabled_svg]:text-text-inverted');
    expect(classes).not.toMatch(/(?:^|\s)bg-text-primary\b/);
    expect(classes).not.toMatch(/#[0-9a-f]{3,6}|rgb\(|hsl\(/i);
  });
});

describe('composerControlClasses', () => {
  it('owns the geometry every labeled composer control shares', () => {
    const classes = composerControlClasses();

    expect(classes).toContain('h-theme-control');
    expect(classes).toContain('rounded-theme-control-round');
    expect(classes).toContain('gap-theme-compact');
  });

  it('draws its border and fills from semantic roles', () => {
    const classes = composerControlClasses();

    expect(classes).toContain('border-border-medium');
    expect(classes).toContain('text-text-primary');
    expect(classes).toContain('hover:bg-surface-hover');
    expect(classes).not.toMatch(/#[0-9a-f]{3,6}|rgb\(|hsl\(/i);
  });
});
