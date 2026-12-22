import DOMPurify from 'dompurify';

/**
 * How much of a file a preview draws. Not a setting: it only bounds the work of this browser until
 * the artifact is saved, and the saved one is shown whole.
 */
export const PREVIEW_LENGTH = 256 * 1024;

/** An empty `sandbox` stops scripts, but not requests: an image could tell another site of it. */
const POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:";

const REMOVED = ['script', 'iframe', 'object', 'embed', 'base', 'meta', 'link', 'form'];

/**
 * Each state of the page is drawn anew, which would start its animations again every time. So all
 * of them are at their end.
 */
const BASE = `*, *::before, *::after {
  animation-delay: 0s !important;
  animation-duration: 0s !important;
  animation-fill-mode: both !important;
  animation-iteration-count: 1 !important;
  transition: none !important;
}`;

const sanitizer = DOMPurify();

export interface PreviewTheme {
  theme: 'light' | 'dark';
  /** The colors that the artifact gets from LibreChat once it is shown for real. */
  variables: Readonly<Record<string, string | undefined>>;
}

const hasContent = (body: HTMLElement): boolean =>
  Array.from(body.childNodes).some((node) =>
    node instanceof Element
      ? node.localName !== 'style'
      : node.nodeType === Node.TEXT_NODE && Boolean(node.textContent?.trim()),
  );

/**
 * A page that is still being written, as a document that can do nothing: no scripts, no forms and
 * no requests. Nothing as long as there would be nothing to see, such as while its styles arrive.
 */
export function buildPreview(html: string, { theme, variables }: PreviewTheme): string | null {
  const clean = sanitizer.sanitize(html.slice(0, PREVIEW_LENGTH), {
    WHOLE_DOCUMENT: true,
    FORBID_TAGS: REMOVED,
  });
  const page = new DOMParser().parseFromString(clean, 'text/html');
  if (!hasContent(page.body)) {
    return null;
  }
  const policy = page.createElement('meta');
  policy.httpEquiv = 'Content-Security-Policy';
  policy.content = POLICY;
  const base = page.createElement('style');
  base.textContent = BASE;
  page.head.prepend(policy, base);
  const root = page.documentElement;
  root.dataset.theme = theme;
  for (const [name, value] of Object.entries(variables)) {
    if (value) {
      root.style.setProperty(name, value);
    }
  }
  return `<!doctype html>${root.outerHTML}`;
}
