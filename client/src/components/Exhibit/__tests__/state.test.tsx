import { createStore } from 'jotai';
import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { ContentParts } from '@librechat/chat/components';
import { ContentTypes, QueryKeys } from 'librechat-data-provider';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { activeRunFamily, activeSubagentPanel, sideChatRequestAtom } from '@librechat/chat/react';
import type { StoredContentPart } from 'librechat-data-provider';
import type { LibraryArtifact } from '@librechat/chat/react';
import {
  draftAtom,
  savedAtom,
  exhibitAtom,
  changingAtom,
  draftArgsAtom,
  openExhibitAtom,
  offerExhibitAtom,
  followExhibitAtom,
  settleExhibitAtom,
  ExhibitSlotContext,
  showExhibitVersionAtom,
} from '../state';
import { undockedArtifacts } from '~/components/Artifacts/state';
import { reviewAtom } from '~/components/Chat/Work/state';
import { ChatSurfaceHarness } from 'test/harness';
import { draftsAtom } from '../edit/store';
import stores from '~/store';
import '~/Providers/MessagePartsHostContext';

const artifact: LibraryArtifact = {
  artifactId: 'artifact_a',
  version: 1,
  kind: 'html',
  title: 'Report',
};
const other: LibraryArtifact = { ...artifact, artifactId: 'artifact_b' };

type Store = ReturnType<typeof createStore>;

describe('what a reply being written has published', () => {
  let store: Store;
  beforeEach(() => {
    store = createStore();
    store.set(activeRunFamily(0), 'run-1');
  });
  const offer = (next: LibraryArtifact, mayOpen = true, newest?: number) =>
    store.set(offerExhibitAtom, next, mayOpen, () => newest);
  const shown = () => store.get(exhibitAtom);

  it('opens by itself once in a run, and not again after it was closed', () => {
    offer(artifact);
    expect(shown()).toMatchObject({ ...artifact, quiet: true });
    store.set(exhibitAtom, null);
    offer(artifact);
    offer(other);
    expect(shown()).toBeNull();

    store.set(activeRunFamily(0), 'run-2');
    offer(other);
    expect(shown()).toMatchObject(other);
  });

  it('replaces one that came by itself when a later run has a new one', () => {
    offer(artifact);
    offer(other);
    expect(shown()).toMatchObject(artifact);

    store.set(activeRunFamily(0), 'run-2');
    offer(other);
    expect(shown()).toMatchObject({ ...other, quiet: true });
  });

  it('leaves one there that came by itself while its text is not saved', () => {
    offer(artifact);
    const file = { original: 'old', text: 'mine', crlf: false, bom: false };
    const draft = { from: 1, base: 1, files: { 'index.html': file } };
    store.set(draftsAtom, { [`reader/${artifact.artifactId}`]: draft });
    store.set(activeRunFamily(0), 'run-2');
    offer(other);
    expect(shown()).toMatchObject(artifact);
    store.set(followExhibitAtom, { callId: 'call', args: '{}', kind: 'html' }, true);
    expect(store.get(draftAtom)).toBeNull();

    store.set(draftsAtom, {});
    offer(other);
    expect(shown()).toMatchObject(other);
  });

  it('leaves one there that the reader has opened, also after it moved on to a new version', () => {
    store.set(exhibitAtom, artifact);
    offer({ ...artifact, version: 2 });
    offer(other);
    expect(shown()).toMatchObject({ artifactId: artifact.artifactId, version: 2 });

    store.set(exhibitAtom, { ...artifact, version: 2, quiet: true });
    store.set(showExhibitVersionAtom, 1, true);
    offer(other);
    expect(shown()).toMatchObject({ artifactId: artifact.artifactId, version: 1 });
  });

  it('moves on to each new version, also if others have published in between', () => {
    offer(artifact);
    offer({ ...artifact, version: 2 });
    expect(shown()).toMatchObject({ version: 2 });
    offer({ ...artifact, version: 4 }, true, 3);
    expect(shown()).toMatchObject({ version: 4, quiet: true });
    offer(artifact);
    expect(shown()).toMatchObject({ version: 4 });
  });

  it('leaves a reader at the older version they chose, until they go to the newest', () => {
    store.set(exhibitAtom, { ...artifact, version: 3 });
    store.set(showExhibitVersionAtom, 2, true);
    offer({ ...artifact, version: 3 });
    offer({ ...artifact, version: 4 });
    expect(shown()).toMatchObject({ version: 2 });
    store.set(showExhibitVersionAtom, 4, false);
    offer({ ...artifact, version: 6 });
    expect(shown()).toMatchObject({ version: 6 });
  });

  it('tells by what was the newest whether one opened from its row is an older one', () => {
    store.set(openExhibitAtom, { ...artifact, version: 2 });
    offer({ ...artifact, version: 4 }, true, 3);
    expect(shown()).toMatchObject({ version: 2 });
    offer({ ...artifact, version: 4 }, true, 2);
    expect(shown()).toMatchObject({ version: 4 });
  });

  it('does not open where it may not, for a later version, or without a run', () => {
    offer(artifact, false);
    offer({ ...artifact, version: 2 });
    store.set(activeRunFamily(0), null);
    offer(artifact);
    expect(shown()).toBeNull();
  });

  it('does not cancel a side chat that is still being fetched', () => {
    store.set(sideChatRequestAtom, {});
    offer(artifact);
    expect(shown()).toBeNull();
    store.set(sideChatRequestAtom, null);
    offer(artifact);
    expect(shown()).toMatchObject(artifact);
  });

  it('takes the place of nothing else', () => {
    store.set(exhibitAtom, other);
    offer(artifact);
    expect(shown()).toEqual(other);
    store.set(exhibitAtom, null);
    store.set(activeSubagentPanel, {
      host: 'conversation',
      parentConversationId: 'parent',
      parentMessageId: 'message',
      toolCallId: 'call',
      partIndex: 0,
      subagentType: 'researcher',
      initialProgress: 1,
      isSubmitting: false,
    });
    offer(artifact);
    expect(shown()).toBeNull();
  });
});

describe('what a reply is still writing', () => {
  let store: Store;
  beforeEach(() => {
    store = createStore();
    store.set(activeRunFamily(0), 'run-1');
  });
  const follow = (callId: string, writing = {}, mayOpen = true) =>
    store.set(followExhibitAtom, { callId, args: '{', kind: 'html', ...writing }, mayOpen);
  const settle = (callId: string) => store.set(settleExhibitAtom, callId);
  const offer = (next: LibraryArtifact) => store.set(offerExhibitAtom, next, true);

  it('is previewed until it is published, and then makes way', () => {
    follow('one');
    expect(store.get(draftAtom)).toBe('one');
    follow('one', { args: '{"title"' });
    expect(store.get(draftArgsAtom)).toBe('{"title"');
    settle('one');
    offer(artifact);
    expect(store.get(draftAtom)).toBeNull();
    expect(store.get(draftArgsAtom)).toBe('');
    expect(store.get(exhibitAtom)).toMatchObject({ ...artifact, quiet: true });
  });

  it('leaves its preview to the artifact that came from it, and to no other', () => {
    const args = JSON.stringify({ title: artifact.title, kind: artifact.kind, files: [] });
    follow('one', { args });
    settle('one');
    offer(artifact);
    expect(store.get(exhibitAtom)).toMatchObject({ ...artifact, quiet: true, drawn: args });
    store.set(showExhibitVersionAtom, 2, false);
    expect(store.get(exhibitAtom)?.drawn).toBeUndefined();

    store.set(openExhibitAtom, null);
    store.set(activeRunFamily(0), 'run-2');
    follow('refused', { args });
    settle('refused');
    offer({ ...other, title: 'Something else' });
    expect(store.get(exhibitAtom)?.drawn).toBeUndefined();
  });

  it('opens again for another try, and shows what was there before in between', () => {
    store.set(exhibitAtom, { ...other, quiet: true });
    follow('one');
    settle('one');
    expect(store.get(draftAtom)).toBeNull();
    expect(store.get(exhibitAtom)).toMatchObject(other);
    follow('two');
    expect(store.get(draftAtom)).toBe('two');
  });

  it('stays closed for the rest of the run once the reader has closed it', () => {
    follow('one');
    store.set(openExhibitAtom, null);
    follow('one', { args: '{"title"' });
    expect(store.get(draftAtom)).toBeNull();
    settle('one');
    offer(artifact);
    follow('two');
    expect(store.get(draftAtom)).toBeNull();
    expect(store.get(exhibitAtom)).toBeNull();
  });

  it('gives way to an artifact that the reader opens, and does not come back over it', () => {
    follow('one');
    store.set(openExhibitAtom, other);
    follow('one');
    settle('one');
    offer(artifact);
    expect(store.get(draftAtom)).toBeNull();
    expect(store.get(exhibitAtom)).toEqual(other);
  });

  it('is not replaced by another call that writes or publishes at the same time', () => {
    follow('one');
    follow('two');
    settle('two');
    offer(other);
    expect(store.get(draftAtom)).toBe('one');
    expect(store.get(exhibitAtom)).toBeNull();
  });

  it('is not previewed where it may not open or its kind is not known yet', () => {
    follow('one', {}, false);
    follow('two', { kind: undefined });
    store.set(sideChatRequestAtom, {});
    follow('four');
    store.set(sideChatRequestAtom, null);
    store.set(exhibitAtom, other);
    follow('five');
    expect(store.get(draftAtom)).toBeNull();
  });

  it('marks the artifact that a call changes for as long as it does', () => {
    const change = { kind: undefined, artifactId: 'artifact_a' };
    follow('one', change);
    follow('two', change);
    expect(store.get(draftAtom)).toBeNull();
    settle('one');
    expect([...store.get(changingAtom)]).toEqual(['artifact_a']);
    settle('two');
    expect(store.get(changingAtom).size).toBe(0);
  });
});

describe('the row of an artifact in a reply', () => {
  const call: StoredContentPart = {
    type: ContentTypes.TOOL_CALL,
    tool_call: {
      id: 'call',
      name: 'create_artifact',
      args: '{"title":"Report"}',
      output: '{"artifact_id":"artifact_a","version":1,"kind":"html","title":"Report"}',
      type: 'tool_call',
      progress: 1,
    },
  };
  let store: Store;
  let client: QueryClient;
  beforeEach(() => {
    client = new QueryClient();
  });
  /** `older` is the id of an artifact inside a message that is on display. */
  const draw = (
    hasSlot: boolean,
    isSubmitting = false,
    older?: string,
    isUndocked = false,
    part = call,
    isReviewing = false,
  ) =>
    render(
      <MemoryRouter>
        <QueryClientProvider client={client}>
          <RecoilRoot
            initializeState={({ set }) => {
              if (older) {
                set(stores.artifactsVisibility, true);
                set(stores.currentArtifactId, older);
              }
            }}
          >
            <ChatSurfaceHarness
              seed={(created) => {
                store = created;
                store.set(activeRunFamily(0), 'run-1');
                if (isUndocked) {
                  store.set(undockedArtifacts, { window, root: document.body });
                }
                if (isReviewing) {
                  store.set(reviewAtom, { id: 'chat' });
                }
              }}
            >
              <ExhibitSlotContext.Provider value={hasSlot}>
                <ContentParts
                  messageId="reply"
                  content={[part]}
                  isCreatedByUser={false}
                  showThinking={false}
                  isSubmitting={isSubmitting}
                  isLatestMessage
                  isLast
                />
              </ExhibitSlotContext.Provider>
            </ChatSurfaceHarness>
          </RecoilRoot>
        </QueryClientProvider>
      </MemoryRouter>,
    );
  const link = () => screen.getByRole('button', { name: /Version 1/ });

  it('opens and closes the panel of the chat', () => {
    draw(true);
    expect(store.get(exhibitAtom)).toBeNull();
    fireEvent.click(link());
    expect(store.get(exhibitAtom)).toEqual(artifact);
    expect(link()).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(link());
    expect(store.get(exhibitAtom)).toBeNull();
  });

  it('opens the panel by itself while the reply is written', () => {
    draw(true, true);
    expect(store.get(exhibitAtom)).toMatchObject({ ...artifact, quiet: true });
  });

  it('lets an open panel ask for the artifact again once a reply has published', () => {
    const key = [QueryKeys.artifact, artifact.artifactId];
    client.setQueryData(key, {});
    draw(true);
    expect(client.getQueryState(key)?.isInvalidated).toBe(false);
    draw(true, true);
    expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  });

  it('does not take the place of an artifact inside a message, unless that has its own window', () => {
    const { unmount } = draw(true, true, 'older');
    expect(store.get(exhibitAtom)).toBeNull();
    fireEvent.click(link());
    expect(store.get(exhibitAtom)).toEqual(artifact);
    unmount();

    draw(true, true, 'older', true);
    expect(store.get(exhibitAtom)).toMatchObject({ ...artifact, quiet: true });
  });

  it('comes out from under the changes when it is asked for, and never by itself', () => {
    const { unmount } = draw(true);
    fireEvent.click(link());
    act(() => store.set(sideChatRequestAtom, {}));
    act(() => store.set(reviewAtom, { id: 'chat' }));
    expect(store.get(sideChatRequestAtom)).toBeNull();
    expect(link()).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(link());
    expect(store.get(reviewAtom)).toBeNull();
    expect(store.get(exhibitAtom)).toEqual(artifact);
    unmount();

    draw(true, true, undefined, false, call, true);
    expect(store.get(exhibitAtom)).toBeNull();
  });

  it('shows what a call has saved before it answered only in its own reply', () => {
    /** Some providers number their calls from zero in every turn. */
    const id = 'call';
    const waiting: StoredContentPart = {
      type: ContentTypes.TOOL_CALL,
      tool_call: { id, name: 'create_artifact', args: '{"title":"Next"}', type: 'tool_call' },
    };
    draw(true, true, undefined, false, waiting);
    act(() => store.set(savedAtom, { earlier: { [id]: artifact } }));
    expect(screen.queryByRole('button', { name: /Version 1/ })).not.toBeInTheDocument();
    act(() => store.set(savedAtom, { reply: { [id]: artifact } }));
    expect(link()).toBeInTheDocument();
  });

  it('opens nothing where the page has no panel, such as a share link', () => {
    draw(false, true);
    expect(screen.getByText('Open this in the original chat.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Version 1/ })).not.toBeInTheDocument();
    expect(store.get(exhibitAtom)).toBeNull();
  });
});
