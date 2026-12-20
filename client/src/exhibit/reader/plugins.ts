import type rehypeHighlight from 'rehype-highlight';
import type rehypeKatex from 'rehype-katex';

/** Typed against the `unified` each package was published with, as in the chat's own list. */
export type Plugins = Array<
  [typeof rehypeKatex] | [typeof rehypeHighlight, { ignoreMissing: boolean; plainText: string[] }]
>;

/** Math and highlighting are large, so a document that has neither does not load them. */
export async function loadPlugins(source: string): Promise<Plugins> {
  const [math, highlight] = await Promise.all([
    source.includes('$$')
      ? Promise.all([
          import('rehype-katex'),
          import('katex/contrib/mhchem'),
          import('katex/dist/katex.min.css'),
        ])
      : undefined,
    /```|~~~/.test(source) ? import('rehype-highlight') : undefined,
  ]);
  const plugins: Plugins = [];
  if (math) {
    plugins.push([math[0].default]);
  }
  if (highlight) {
    plugins.push([highlight.default, { ignoreMissing: true, plainText: ['mermaid'] }]);
  }
  return plugins;
}
