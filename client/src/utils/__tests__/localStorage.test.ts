import { createStore } from 'jotai';
import { LocalStorageKeys, request } from 'librechat-data-provider';
import {
  unstoredDrafts,
  claimLocalStorage,
  clearLocalStorage,
  canWriteAccountStorage,
  clearAllConversationStorage,
  isLocalStorageOwnedByAnotherUser,
} from '../localStorage';
import { beginFileSearchUpload, completeFileSearchUpload } from '~/hooks/Files/search';
import { getDraft, getFilesDraft, setDraft, setFilesDraft } from '../drafts';
import { mcpPinnedAtom, mcpValuesAtomFamily } from '~/store/mcp';
import { PRODUCT_SESSION_END_EVENT } from '../productSession';
import { updateLastSelectedModel } from '../endpoints';
import { storeEndpointSettings } from '../convos';
import { setFileSearchChoice } from '../choices';

describe('clearAllConversationStorage', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('wipes the selection and conversation state but keeps unrelated keys', () => {
    localStorage.setItem(LocalStorageKeys.LAST_SPEC, 'some-spec');
    localStorage.setItem(LocalStorageKeys.LAST_MODEL, JSON.stringify({ openAI: 'gpt-4o' }));
    localStorage.setItem(LocalStorageKeys.LAST_TOOLS, JSON.stringify(['web_search']));
    localStorage.setItem(
      `${LocalStorageKeys.LAST_CONVO_SETUP}_0`,
      JSON.stringify({ spec: 'some-spec' }),
    );
    localStorage.setItem(`${LocalStorageKeys.AGENT_ID_PREFIX}0`, 'agent_1');
    localStorage.setItem('unrelated-key', 'keep-me');

    clearAllConversationStorage();

    expect(localStorage.getItem(LocalStorageKeys.LAST_SPEC)).toBeNull();
    expect(localStorage.getItem(LocalStorageKeys.LAST_MODEL)).toBeNull();
    expect(localStorage.getItem(LocalStorageKeys.LAST_TOOLS)).toBeNull();
    expect(localStorage.getItem(`${LocalStorageKeys.LAST_CONVO_SETUP}_0`)).toBeNull();
    expect(localStorage.getItem(`${LocalStorageKeys.AGENT_ID_PREFIX}0`)).toBeNull();
    expect(localStorage.getItem('unrelated-key')).toBe('keep-me');
  });
});

describe('clearLocalStorage', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('drops composer drafts so an account change cannot restore the last user text', () => {
    /** A files draft carries the whole text of a paste held as a file, and the browser tab keeps
     * its identity across an in-app account switch, so leaving these behind let the next account
     * be handed the previous one's writing by the ordinary draft restore. */
    localStorage.setItem(
      `${LocalStorageKeys.FILES_DRAFT}new`,
      JSON.stringify({ fileIds: [], pendingPastes: { 'paste-1': { encodedText: 'c2VjcmV0' } } }),
    );
    localStorage.setItem(`${LocalStorageKeys.TEXT_DRAFT}new`, 'half-written message');
    localStorage.setItem('unrelated-key', 'keep-me');

    clearLocalStorage();

    expect(localStorage.getItem(`${LocalStorageKeys.FILES_DRAFT}new`)).toBeNull();
    expect(localStorage.getItem(`${LocalStorageKeys.TEXT_DRAFT}new`)).toBeNull();
    expect(localStorage.getItem('unrelated-key')).toBe('keep-me');
  });

  it('drops them even for the pane skipFirst would otherwise spare', () => {
    localStorage.setItem(`${LocalStorageKeys.FILES_DRAFT}new:0`, JSON.stringify({ fileIds: [] }));
    localStorage.setItem(`${LocalStorageKeys.TEXT_DRAFT}new:0`, 'first pane text');

    clearLocalStorage(true);

    expect(localStorage.getItem(`${LocalStorageKeys.FILES_DRAFT}new:0`)).toBeNull();
    expect(localStorage.getItem(`${LocalStorageKeys.TEXT_DRAFT}new:0`)).toBeNull();
  });

  it('drops the product session record, whose key carries the account IDs', () => {
    localStorage.setItem('lc-product-session:["user-1","tenant-1"]', '{}');

    clearLocalStorage();

    expect(localStorage.getItem('lc-product-session:["user-1","tenant-1"]')).toBeNull();
  });

  it('announces the session end while the product session records still exist', () => {
    const key = 'lc-product-session:["user-1","tenant-1"]';
    localStorage.setItem(key, '{}');
    sessionStorage.setItem(`${key}:tab-1`, '{}');
    const seen: Array<string | null> = [];
    const listener = () => {
      seen.push(localStorage.getItem(key), sessionStorage.getItem(`${key}:tab-1`));
    };
    window.addEventListener(PRODUCT_SESSION_END_EVENT, listener);
    try {
      clearLocalStorage();
    } finally {
      window.removeEventListener(PRODUCT_SESSION_END_EVENT, listener);
    }

    expect(seen).toEqual(['{}', '{}']);
    expect(localStorage.getItem(key)).toBeNull();
  });

  it('drops the tab-scoped product session record', () => {
    sessionStorage.setItem('lc-product-session:["user-1","tenant-1"]:tab-1', '{}');
    sessionStorage.setItem('unrelated-key', 'keep-me');

    clearLocalStorage();

    expect(sessionStorage.getItem('lc-product-session:["user-1","tenant-1"]:tab-1')).toBeNull();
    expect(sessionStorage.getItem('unrelated-key')).toBe('keep-me');
  });
});

describe('words held in memory', () => {
  beforeEach(() => {
    localStorage.clear();
    unstoredDrafts.clear();
  });

  /** Another tab may have claimed storage for the next account first, so nothing is wiped here. */
  it('are not handed to the next account that signs in on this tab', () => {
    claimLocalStorage('alice-id');
    unstoredDrafts.set(`${LocalStorageKeys.TEXT_DRAFT}new`, 'alice only');
    localStorage.setItem('librechat-storage-owner', 'bob-id');

    claimLocalStorage('bob-id');

    expect(unstoredDrafts.size).toBe(0);
  });
});

describe('cross-account storage write guard', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    localStorage.clear();
    request.clearAuthSessionIdentity();
  });

  afterEach(() => {
    request.clearAuthSessionIdentity();
    localStorage.clear();
    jest.useRealTimers();
  });

  it('refuses draft and last-conversation writes once another account claims storage', () => {
    claimLocalStorage('alice-id');
    request.setAuthSessionIdentity({ id: 'alice-id' });
    expect(canWriteAccountStorage()).toBe(true);

    // Another tab signs in as Bob and claims storage, then writes Bob's draft and model.
    claimLocalStorage('bob-id');
    request.setAuthSessionIdentity({ id: 'bob-id' });
    setDraft({ id: 'new', value: 'bob draft' });
    setFilesDraft('new', { fileIds: ['bob-file'], pendingPastes: {} });
    updateLastSelectedModel({ endpoint: 'openAI', model: 'gpt-bob' });

    // Switch back to Tab 1's identity (still Alice before refresh).
    request.setAuthSessionIdentity({ id: 'alice-id' });
    expect(isLocalStorageOwnedByAnotherUser('alice-id')).toBe(true);
    expect(canWriteAccountStorage()).toBe(false);

    // Departing Alice tab attempts to autosave text, files, model, MCP, and file-search settings.
    const jotaiStore = createStore();
    localStorage.setItem(`${LocalStorageKeys.LAST_MCP_}new`, JSON.stringify(['bob-mcp']));
    localStorage.setItem(LocalStorageKeys.PIN_MCP_, JSON.stringify(true));

    setDraft({ id: 'new', value: 'alice late draft' });
    setFilesDraft('new', { fileIds: ['alice-file'], pendingPastes: {} });
    updateLastSelectedModel({ endpoint: 'openAI', model: 'gpt-alice' });
    storeEndpointSettings({ endpoint: 'openAI', model: 'gpt-alice' } as never);
    setFileSearchChoice('new', true);
    jotaiStore.set(mcpValuesAtomFamily('new'), ['alice-mcp']);
    jotaiStore.set(mcpPinnedAtom, false);
    const upload = beginFileSearchUpload('fs-file-1', 'new');
    completeFileSearchUpload('fs-file-1', 'new', upload.choiceRevision);

    // Guard continues to hold during teardown after clearAuthSessionIdentity({ retainOwner: true }).
    request.clearAuthSessionIdentity({ retainOwner: true });
    expect(canWriteAccountStorage()).toBe(false);
    setDraft({ id: 'new', value: 'alice teardown draft' });

    expect(getDraft('new')).toBe('bob draft');
    expect(getFilesDraft('new').fileIds).toEqual(['bob-file']);
    expect(JSON.parse(localStorage.getItem(LocalStorageKeys.LAST_MODEL) ?? '{}')).toEqual({
      openAI: 'gpt-bob',
    });
    expect(JSON.parse(localStorage.getItem(`${LocalStorageKeys.LAST_MCP_}new`) ?? '[]')).toEqual([
      'bob-mcp',
    ]);
    expect(JSON.parse(localStorage.getItem(LocalStorageKeys.PIN_MCP_) ?? 'false')).toBe(true);
    expect(localStorage.getItem('file-search-choice:new')).toBeNull();
    expect(localStorage.getItem(`${LocalStorageKeys.LAST_FILE_SEARCH_TOGGLE_}new`)).toBeNull();
  });
});
