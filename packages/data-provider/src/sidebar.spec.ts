import { interfaceSchema } from './config';

describe('sidebar navigation labels configuration', () => {
  it('keeps an omitted setting absent so users can choose their layout', () => {
    expect(interfaceSchema.parse(undefined).sidebarLabels).toBeUndefined();
    expect(interfaceSchema.parse({}).sidebarLabels).toBeUndefined();
  });

  it.each([true, false])('preserves an enforced organization setting: %s', (sidebarLabels) => {
    expect(interfaceSchema.parse({ sidebarLabels }).sidebarLabels).toBe(sidebarLabels);
  });

  it.each(['true', 1, null])('rejects invalid sidebarLabels: %p', (sidebarLabels) => {
    expect(interfaceSchema.safeParse({ sidebarLabels }).success).toBe(false);
  });
});

describe('sidebar section presentation configuration', () => {
  it('leaves an omitted presentation configurable by the browser', () => {
    expect(interfaceSchema.parse(undefined).sidebarPresentation).toBeUndefined();
    expect(interfaceSchema.parse({}).sidebarPresentation).toBeUndefined();
  });
  it.each(['panel', 'workspace'])('preserves enforced %s presentation', (sidebarPresentation) => {
    expect(interfaceSchema.parse({ sidebarPresentation }).sidebarPresentation).toBe(
      sidebarPresentation,
    );
  });
  it.each([true, false, 'fullscreen', null])(
    'rejects invalid presentation %p',
    (sidebarPresentation) => {
      expect(interfaceSchema.safeParse({ sidebarPresentation }).success).toBe(false);
    },
  );
});
