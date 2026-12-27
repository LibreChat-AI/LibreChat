/** An address signed now, one signed three hours ago, one nobody answers, or no address. */
export type Source = 'now' | 'old' | 'away' | 'loading' | 'gone' | 'error';

/** Runs the artifacts that are written into a message, in place of the server LibreChat uses. */
export const BUNDLER = 'https://bundler.example/';

/** The body of a page that keeps its own field focused and logs its keys. */
export const FOCUSING = `<input aria-label="Own"><script>addEventListener('keydown', ({ key }) => console.log('page key ' + key), true); setInterval(() => { window.focus(); document.querySelector('input').focus(); }, 50);</script>`;

/** Each state of the panel: the artifact, what LibreChat answers first, and each time after. */
export const states: Record<string, { label: string; id: string; first: Source; then: Source }> = {
  page: { label: 'Page', id: 'dashboard', first: 'now', then: 'now' },
  document: { label: 'Document', id: 'document', first: 'now', then: 'now' },
  diagram: { label: 'Diagram', id: 'diagram', first: 'now', then: 'now' },
  loading: { label: 'Loading', id: 'dashboard', first: 'loading', then: 'loading' },
  slow: { label: 'Takes long to start', id: 'slow', first: 'now', then: 'now' },
  renewed: { label: 'Expired, renewed by itself', id: 'dashboard', first: 'old', then: 'now' },
  expired: { label: 'Expired', id: 'dashboard', first: 'old', then: 'old' },
  away: { label: 'Cannot be reached', id: 'dashboard', first: 'away', then: 'away' },
  failed: { label: 'Cannot be displayed', id: 'unreadable', first: 'now', then: 'now' },
  gone: { label: 'Deleted or no access', id: 'dashboard', first: 'gone', then: 'gone' },
  error: { label: 'LibreChat does not answer', id: 'dashboard', first: 'error', then: 'now' },
};

/** An artifact with several versions: which one, and the version that is opened. */
export const opened: Record<
  string,
  { label: string; id: string; version: number; isChanging?: true }
> = {
  versions: { label: 'Versions', id: 'garden', version: 6 },
  changing: { label: 'A call writes the next version', id: 'garden', version: 6, isChanging: true },
  older: { label: 'An older version', id: 'garden', version: 3 },
  visitor: { label: 'An older version, only viewing', id: 'visitor', version: 3 },
  pruned: { label: 'A version no longer kept', id: 'garden', version: 1 },
  files: { label: 'Files of all sorts', id: 'assorted', version: 1 },
  faulty: { label: 'Problems', id: 'shelved-faulty', version: 1 },
  undrawn: { label: 'Problem in a diagram', id: 'shelved-broken', version: 1 },
  empty: { label: 'Shows nothing', id: 'shelved-blank', version: 1 },
  live: { label: 'Live data', id: 'shelved-live', version: 1 },
  'live-hidden': { label: 'Live, hidden text', id: 'shelved-live-hidden', version: 1 },
  'live-busy': { label: 'Live, too many', id: 'shelved-live-busy', version: 1 },
  'live-failed': { label: 'Live, one fails', id: 'shelved-live-failed', version: 1 },
  'live-connect': { label: 'Live, not connected', id: 'shelved-live-connect', version: 1 },
  'live-company': { label: 'Live, company sign-in', id: 'shelved-live-company', version: 1 },
  'live-missing': { label: 'Live, no server', id: 'shelved-live-missing', version: 1 },
  contested: { label: 'Someone else changes it', id: 'contested', version: 3 },
};
