import { contentTypeOf } from './policy';

/** The kinds of artifact, and which file of one is opened first. */
export interface Shown {
  /** Documents and diagrams are shown by our reader page, everything else is a page itself. */
  kind: 'html' | 'react' | 'document' | 'diagram';
  entry: string;
}

export interface ContentAddress {
  /** What a frame opens to show the version. */
  url: string;
  /** All that this frame may be led to: one page, or with a slash at the end all files below it. */
  scope: string;
  /** An image or text file cannot say that it is there, so the frame's own event has to do. */
  isPlain: boolean;
}

export const isRead = ({ kind, entry }: Shown): boolean =>
  kind === 'document' || (kind === 'diagram' && !/\.svg$/i.test(entry));

/** `base` is the signed address of the version, with a slash at the end. */
export const entryOf = (base: string, { entry }: Shown): string =>
  `${base}files/${entry.split('/').map(encodeURIComponent).join('/')}`;

export function contentOf(base: string, shown: Shown): ContentAddress {
  return isRead(shown)
    ? { url: `${base}reader`, scope: `${base}reader`, isPlain: false }
    : {
        url: entryOf(base, shown),
        scope: `${base}files/`,
        isPlain: !contentTypeOf(shown.entry).startsWith('text/html'),
      };
}
