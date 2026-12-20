/**
 * Tokens that land in the served HTML/JS shell. Source keeps LibreChat names so
 * upstream merges stay clean; build and HTML serve rewrite these so page source
 * shows the deployment brand.
 *
 * Do not map `x-librechat-` headers here: client and server must keep the same
 * wire names, and rewriting only one side breaks requests.
 */
export const PAGE_SOURCE_REPLACEMENTS: ReadonlyArray<readonly [string, string]> = [
  ['__LIBRECHAT_CONFIG__', '__AHLIGPT_CONFIG__'],
  ['data-librechat-', 'data-ahligpt-'],
];

export function rewritePageSource(text: string): string {
  let out = text;
  for (const [from, to] of PAGE_SOURCE_REPLACEMENTS) {
    if (out.includes(from)) {
      out = out.split(from).join(to);
    }
  }
  return out;
}
