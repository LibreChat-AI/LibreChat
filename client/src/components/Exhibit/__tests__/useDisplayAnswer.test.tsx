import { RecoilRoot } from 'recoil';
import { createStore, Provider } from 'jotai';
import { dataService } from 'librechat-data-provider';
import { activeRunFamily } from '@librechat/chat/react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ArtifactVersionEvent } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import { draftAtom, exhibitAtom, followExhibitAtom, savedAtom } from '../state';
import useDisplayAnswer from '../useDisplayAnswer';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, dataService: { ...actual.dataService, reportArtifact: jest.fn() } };
});
const decline = jest.mocked(dataService.reportArtifact);

const event: ArtifactVersionEvent = {
  artifactId: 'artifact_a',
  version: 1,
  kind: 'html',
  title: 'Report',
  ask: 'question',
  tool_call_id: 'call',
  message_id: 'reply',
};
const { artifactId, version, kind, title } = event;
const artifact = { artifactId, version, kind, title };

let store: ReturnType<typeof createStore>;

beforeEach(() => {
  store = createStore();
  store.set(activeRunFamily(0), 'run');
  decline.mockReset().mockResolvedValue(undefined);
});
afterEach(() => jest.restoreAllMocks());

/** Sends the event and waits for what the hook sends, which React Query does a moment later. */
async function answer(sent = event) {
  const client = new QueryClient();
  const { result } = renderHook(() => useDisplayAnswer(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <RecoilRoot>
          <Provider store={store}>{children}</Provider>
        </RecoilRoot>
      </QueryClientProvider>
    ),
  });
  await act(async () => {
    result.current(sent);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

it('opens a new artifact while the call still waits, and leaves the answer to the panel', async () => {
  await answer();
  expect(store.get(exhibitAtom)).toMatchObject(artifact);
  expect(store.get(savedAtom)).toEqual({ reply: { call: artifact } });
  expect(decline).not.toHaveBeenCalled();
});

it('puts what was saved in the place of its preview', async () => {
  store.set(followExhibitAtom, { callId: 'call', args: '{"kind":"html"', kind: 'html' }, true);
  expect(store.get(draftAtom)).toBe('call');
  await answer();
  expect(store.get(draftAtom)).toBeNull();
  expect(store.get(exhibitAtom)).toMatchObject(artifact);
  expect(decline).not.toHaveBeenCalled();
});

it('moves a panel that shows the version before', async () => {
  store.set(exhibitAtom, artifact);
  await answer({ ...event, version: 2 });
  expect(store.get(exhibitAtom)).toMatchObject({ version: 2 });
  expect(decline).not.toHaveBeenCalled();
});

it.each<[string, () => ArtifactVersionEvent]>([
  ['the panel is closed', () => ({ ...event, version: 2 })],
  [
    'the reader looks at an older version',
    () => {
      store.set(exhibitAtom, artifact);
      return { ...event, version: 4 };
    },
  ],
  [
    'the reader has opened something else',
    () => {
      store.set(exhibitAtom, { ...artifact, artifactId: 'artifact_b' });
      return event;
    },
  ],
  [
    'another call is being previewed',
    () => {
      store.set(followExhibitAtom, { callId: 'other', args: '{"kind":"html"', kind: 'html' }, true);
      return event;
    },
  ],
  [
    'nobody can see the tab',
    () => {
      jest.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      return event;
    },
  ],
])('tells the run that it need not wait when %s', async (_name, prepare) => {
  const sent = prepare();
  await answer(sent);
  await waitFor(() => expect(decline).toHaveBeenCalledTimes(1));
  expect(decline).toHaveBeenCalledWith('artifact_a', sent.version, {
    renderId: 'question',
    declined: true,
  });
});

it('opens and moves nothing for a run that only inspects a version', async () => {
  const inspection = { ...event, inspect: true };
  await answer(inspection);
  expect(store.get(exhibitAtom)).toBeNull();
  expect(store.get(savedAtom)).toEqual({});
  expect(decline).toHaveBeenCalledTimes(1);

  store.set(exhibitAtom, artifact);
  await answer(inspection);
  await answer({ ...inspection, version: 2 });
  expect(store.get(exhibitAtom)).toEqual(artifact);
  expect(decline).toHaveBeenCalledTimes(2);
});

it('does not mind when the answer cannot be sent', async () => {
  decline.mockRejectedValue(new Error('offline'));
  await answer({ ...event, version: 2 });
  expect(decline).toHaveBeenCalledTimes(1);
});
