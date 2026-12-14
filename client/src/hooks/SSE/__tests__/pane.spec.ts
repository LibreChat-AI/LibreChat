import { replaceNewConversationUrl } from '../pane';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, resolveAppUrl: (url: string) => actual.resolveAppUrl(url, '/sub') };
});
jest.mock('@librechat/chat', () => ({ isStoppedRun: jest.fn(), resolveDetachedRunEnd: jest.fn() }));
jest.mock('@librechat/chat/react', () => ({}));
jest.mock('~/utils', () => ({ clearComposerDrafts: jest.fn(), resolveRunEndTarget: jest.fn() }));
jest.mock('../atoms', () => ({ activeRunFamily: jest.fn() }));

describe('replaceNewConversationUrl — subdirectory deployment (/sub)', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('replaces the base-prefixed new-conversation URL and keeps the base and query', () => {
    window.history.replaceState(null, '', '/sub/c/new?agent_id=a1');
    replaceNewConversationUrl('convo-1');
    expect(window.location.pathname).toBe('/sub/c/convo-1');
    expect(window.location.search).toBe('?agent_id=a1');
  });

  it('leaves other URLs untouched', () => {
    window.history.replaceState(null, '', '/sub/c/convo-0');
    replaceNewConversationUrl('convo-1');
    expect(window.location.pathname).toBe('/sub/c/convo-0');
  });
});
