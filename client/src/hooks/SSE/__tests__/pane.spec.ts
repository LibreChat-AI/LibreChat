import { replaceNewConversationUrl } from '../pane';

jest.mock('@librechat/chat', () => ({ isStoppedRun: jest.fn(), resolveDetachedRunEnd: jest.fn() }));
jest.mock('@librechat/chat/react', () => ({}));
jest.mock('~/utils', () => ({ clearComposerDrafts: jest.fn(), resolveRunEndTarget: jest.fn() }));
jest.mock('../atoms', () => ({ activeRunFamily: jest.fn() }));

describe('replaceNewConversationUrl under subdirectory deployment (/sub)', () => {
  let baseEl: HTMLBaseElement | null = null;

  const setBaseHref = (href: string) => {
    baseEl?.remove();
    baseEl = document.createElement('base');
    baseEl.setAttribute('href', href);
    document.head.appendChild(baseEl);
  };

  afterEach(() => {
    baseEl?.remove();
    baseEl = null;
    window.history.replaceState(null, '', '/');
  });

  it.each([
    ['/sub/', '/sub'],
    [`${window.location.origin}/sub/`, '/sub'],
    ['/c/', '/c'],
  ])(
    'replaces the base-prefixed new-conversation URL when <base href="%s"> is set',
    (href, prefix) => {
      setBaseHref(href);
      window.history.replaceState(null, '', `${prefix}/c/new?agent_id=a1`);
      replaceNewConversationUrl('convo-1');
      expect(window.location.pathname).toBe(`${prefix}/c/convo-1`);
      expect(window.location.search).toBe('?agent_id=a1');
    },
  );

  it('leaves other URLs untouched', () => {
    setBaseHref('/sub/');
    window.history.replaceState(null, '', '/sub/c/convo-0');
    replaceNewConversationUrl('convo-1');
    expect(window.location.pathname).toBe('/sub/c/convo-0');
  });
});
