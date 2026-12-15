/** An address signed now, one signed three hours ago, one nobody answers, or no address. */
export type Source = 'now' | 'old' | 'away' | 'loading' | 'gone' | 'error';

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
