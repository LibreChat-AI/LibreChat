import { useEffect, useState } from 'react';
import type rehypeHighlight from 'rehype-highlight';
import type rehypeKatex from 'rehype-katex';
import type { LazyImport } from '../lazy';
import { langSubset } from '../../core/markdown/languages';
import { useLazyImport } from '../lazy';

/** The two plugins as their packages type them, which is against the `unified` each was published
 *  with; a renderer on another major casts where it hands the list to its processor. Each loads
 *  on demand independently so math-only turns never wait on highlight.js and code-only turns
 *  never download KaTeX. */
export type RehypeModules = {
  rehypeKatex?: typeof rehypeKatex;
  rehypeHighlight?: typeof rehypeHighlight;
};

/** The `rehype-highlight` options a renderer picks its highlighting with. */
export type HighlightOptions = { detect?: boolean; ignoreMissing: boolean; subset?: string[] };

/** What `toRehypePlugins` returns: math first, then highlighting with its options. */
export type RehypePlugins = Array<
  [typeof rehypeKatex] | [typeof rehypeHighlight, HighlightOptions]
>;

/**
 * KaTeX and highlight.js are a large share of the markdown pipeline, and they act only on math
 * and fenced code. Loading each on first need keeps both out of the boot bundle and avoids
 * stalling math rendering behind highlight.js (or vice versa) on slow links.
 */
let loadedKatex: typeof rehypeKatex | null = null;
let pendingKatex: Promise<typeof rehypeKatex> | null = null;
let loadedHighlight: typeof rehypeHighlight | null = null;
let pendingHighlight: Promise<typeof rehypeHighlight> | null = null;
let snapshot: RehypeModules | null = null;

function readLoadedModules(): RehypeModules | null {
  if (loadedKatex == null && loadedHighlight == null) {
    return null;
  }
  if (
    snapshot != null &&
    snapshot.rehypeKatex === (loadedKatex ?? undefined) &&
    snapshot.rehypeHighlight === (loadedHighlight ?? undefined)
  ) {
    return snapshot;
  }
  snapshot = {
    ...(loadedKatex != null ? { rehypeKatex: loadedKatex } : {}),
    ...(loadedHighlight != null ? { rehypeHighlight: loadedHighlight } : {}),
  };
  return snapshot;
}

function loadKatexModule(lazy: LazyImport): Promise<typeof rehypeKatex> {
  if (loadedKatex != null) {
    return Promise.resolve(loadedKatex);
  }
  pendingKatex ??= lazy(() =>
    Promise.all([
      import('rehype-katex'),
      import('katex/contrib/mhchem'),
      ...(typeof __PACKED_CHAT__ !== 'undefined' && __PACKED_CHAT__
        ? []
        : [import('katex/dist/katex.min.css'), import('katex/dist/contrib/copy-tex.js')]),
    ]),
  )
    .then(([katex]) => {
      loadedKatex = katex.default;
      return loadedKatex;
    })
    .catch((error: unknown) => {
      pendingKatex = null;
      throw error;
    });
  return pendingKatex;
}

function loadHighlightModule(lazy: LazyImport): Promise<typeof rehypeHighlight> {
  if (loadedHighlight != null) {
    return Promise.resolve(loadedHighlight);
  }
  pendingHighlight ??= lazy(() => import('rehype-highlight'))
    .then((highlight) => {
      loadedHighlight = highlight.default;
      return loadedHighlight;
    })
    .catch((error: unknown) => {
      pendingHighlight = null;
      throw error;
    });
  return pendingHighlight;
}

/** `lazy` is the host's wrapper for an on-demand import; see `LazyImportProvider`. */
export function loadRehypeModules(
  lazy: LazyImport = (load) => load(),
): Promise<Required<RehypeModules>> {
  return Promise.all([loadKatexModule(lazy), loadHighlightModule(lazy)]).then(
    ([katex, highlight]) => ({
      rehypeKatex: katex,
      rehypeHighlight: highlight,
    }),
  );
}

/** Already loaded, for render paths that cannot wait (the error boundary's fallback). */
export const getLoadedRehypeModules = (): RehypeModules | null => readLoadedModules();

/**
 * Math needs a remark-math delimiter, and a message highlights only a fence that names its
 * language. Anything else passes through both plugins untouched. Indented and unlabeled code is
 * not detected here: the renderers that guess its language load the plugins regardless.
 */
const NEEDS_MATH = /\$|\\\(|\\\[/;
const NEEDS_HIGHLIGHT = /```|~~~/;

export const needsMath = (text: string): boolean => NEEDS_MATH.test(text);
export const needsHighlight = (text: string): boolean => NEEDS_HIGHLIGHT.test(text);
export const needsRehype = (text: string): boolean =>
  NEEDS_MATH.test(text) || NEEDS_HIGHLIGHT.test(text);

/** Attempts after a failed load, spaced 1s, 2s, 4s apart, before waiting for a remount. */
const MAX_LOAD_RETRIES = 3;

/**
 * The math and highlighting plugins, or null until at least one has loaded. `text` decides
 * which plugin this render starts loading: math-only text loads KaTeX without waiting for
 * highlight.js, code-only text loads highlight.js without downloading KaTeX, and plain text
 * loads neither. Renderers that guess the language (`DETECT_HIGHLIGHT`) pass `detectsLanguage`
 * so highlighting always loads for unlabeled or indented blocks. Without the plugins the output
 * is identical except that math and code are unformatted, so callers render immediately and
 * upgrade as each resolves.
 */
export function useRehypeModules(text: string, detectsLanguage = false): RehypeModules | null {
  const lazy = useLazyImport();
  const needMath = needsMath(text);
  const needHighlight = detectsLanguage || needsHighlight(text);
  const [modules, setModules] = useState<RehypeModules | null>(readLoadedModules);
  const [mathAttempt, setMathAttempt] = useState(0);
  const [highlightAttempt, setHighlightAttempt] = useState(0);

  useEffect(() => {
    if (!needMath || mathAttempt > MAX_LOAD_RETRIES) {
      return;
    }
    if (loadedKatex != null) {
      setModules(readLoadedModules());
      return;
    }
    let active = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    loadKatexModule(lazy).then(
      () => active && setModules(readLoadedModules()),
      () => {
        if (active) {
          retry = setTimeout(() => setMathAttempt((count) => count + 1), 1000 * 2 ** mathAttempt);
        }
      },
    );
    return () => {
      active = false;
      clearTimeout(retry);
    };
  }, [needMath, mathAttempt, lazy]);

  useEffect(() => {
    if (!needHighlight || highlightAttempt > MAX_LOAD_RETRIES) {
      return;
    }
    if (loadedHighlight != null) {
      setModules(readLoadedModules());
      return;
    }
    let active = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    loadHighlightModule(lazy).then(
      () => active && setModules(readLoadedModules()),
      () => {
        if (active) {
          retry = setTimeout(
            () => setHighlightAttempt((count) => count + 1),
            1000 * 2 ** highlightAttempt,
          );
        }
      },
    );
    return () => {
      active = false;
      clearTimeout(retry);
    };
  }, [needHighlight, highlightAttempt, lazy]);

  /* Detection only decides whether to fetch: once loaded, every renderer gets the plugins, so a
     pattern the check misses can never strip formatting the text would otherwise get. */
  return readLoadedModules() ?? modules;
}

/** Chat messages: a language is highlighted only when the fence names it. */
export const MESSAGE_HIGHLIGHT: HighlightOptions = {
  detect: false,
  ignoreMissing: true,
  subset: langSubset,
};
/** Prompt cards highlight with highlight.js defaults. */
export const PROMPT_HIGHLIGHT: HighlightOptions = { ignoreMissing: true };
/** Prompt and skill previews guess the language of unlabeled blocks. */
export const DETECT_HIGHLIGHT: HighlightOptions = {
  detect: true,
  ignoreMissing: true,
  subset: langSubset,
};

export function toRehypePlugins(
  modules: RehypeModules | null,
  highlight: HighlightOptions = MESSAGE_HIGHLIGHT,
): RehypePlugins {
  if (modules == null) {
    return [];
  }
  const plugins: RehypePlugins = [];
  if (modules.rehypeKatex) {
    plugins.push([modules.rehypeKatex]);
  }
  if (modules.rehypeHighlight) {
    plugins.push([modules.rehypeHighlight, highlight]);
  }
  return plugins;
}
