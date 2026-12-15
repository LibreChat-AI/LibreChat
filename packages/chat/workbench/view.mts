/**
 * What a workbench URL selects. The page reads it and the measure command writes it, so this
 * module has no dependency and runs in both.
 */
export const frames = ['panel', 'wide', 'page'] as const;
export const modes = ['light', 'dark'] as const;
export const themes = ['default', 'reference'] as const;
/** Where the host page declares its own cascade layer: before the chat's layer or after it. */
export const layers = ['before', 'after'] as const;
export const speeds = ['real', 'fast', 'instant'] as const;
export const backends = ['replay', 'live'] as const;
/** `ChatPanel`, or the same panel put together from the parts the package exports. */
export const panels = ['stock', 'composed'] as const;

export type FrameName = (typeof frames)[number];
export type Speed = (typeof speeds)[number];

export type View = {
  /** A name in the page's registry of scenarios, `catalog`. */
  scenario: string;
  frame: FrameName;
  mode: (typeof modes)[number];
  theme: (typeof themes)[number];
  layer: (typeof layers)[number];
  speed: Speed;
  backend: (typeof backends)[number];
  panel: (typeof panels)[number];
  /** The workbench's own control bar, hidden in screenshots. */
  bar: boolean;
};

/** One scenario of the page's registry, as the measure command reads it from the page. */
export type Entry = { name: string; looks: boolean; composed: boolean };

const pick = <T extends string>(values: readonly T[], value: string | null): T =>
  values.find((known) => known === value) ?? values[0];

/** Reads a query string. An unknown value falls back to the first of its list. */
export function parseView(search: string, scenarios: readonly string[]): View {
  const query = new URLSearchParams(search);
  return {
    scenario: pick(scenarios, query.get('scenario')),
    frame: pick(frames, query.get('frame')),
    mode: pick(modes, query.get('mode')),
    theme: pick(themes, query.get('theme')),
    layer: pick(layers, query.get('layer')),
    speed: pick(speeds, query.get('speed')),
    backend: pick(backends, query.get('backend')),
    panel: pick(panels, query.get('panel')),
    bar: query.get('bar') !== 'off',
  };
}

/** The query string that reproduces a view. */
export function formatView({ bar, ...view }: Partial<View>): string {
  return `?${new URLSearchParams({ ...view, ...(bar === false && { bar: 'off' }) })}`;
}
