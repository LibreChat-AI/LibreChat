import React from 'react';
import { act, render, renderHook } from '@testing-library/react';
import { getDefaultStore, useAtomValue, useSetAtom } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RecoilRoot, useSetRecoilState, type MutableSnapshot } from 'recoil';
import { queuedMessagesByConvoId, resetQueueFamilies } from '@librechat/chat/react';
import { ComposerRestoreProvider, useComposerRestoreHost } from '@librechat/chat/react';
import { useSteerRecovery, isSubmittingFamily, resetSubmitting } from '@librechat/chat/react';
import {
  pendingSteerCancelClientIdsFamily,
  acceptedSteerClientIdsByConvoId,
  activeGenerationCreatedAtByConvoId,
  appliedSteerIdsByConvoId,
  pendingSteersByConvoId,
  resetSteerFamilies,
} from '@librechat/chat/react';
import type { CodeApprovalMode } from 'librechat-data-provider';
import type { RewakeDrain } from '@librechat/chat/react';
import { ChatSettingsContext, defaultChatSettings } from '~/Providers/ChatSettingsContext';
import { usePaneConversations } from '~/routes/ChatSettings';
import { SteerHostTestProvider } from 'test/steerHost';
import store from '~/store';

const mockMutateAsync = jest.fn();
const mockCancelSteer = jest.fn();
/** Whether the steer mutation runs on React Query itself rather than a bare `mutateAsync`
 *  stub, for a case that depends on what the library does with a request that outlives its
 *  component. */
let mockRealSteerMutation = false;

jest.mock('~/data-provider', () => ({
  useSteerMessageMutation: () => {
    const { useMutation } = jest.requireActual('@tanstack/react-query');
    const mutation = useMutation({ mutationFn: (request: unknown) => mockMutateAsync(request) });
    return mockRealSteerMutation ? mutation : { mutateAsync: mockMutateAsync };
  },
  useCancelSteerMutation: () => ({ mutateAsync: mockCancelSteer }),
}));

/** The POST settles through the returned promise, so every case has to let the
 *  microtask queue run before asserting. */
const flush = () => act(async () => undefined);

const CONVO_ID = 'convo-steer-recovery';

const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });

/** The hook resolves "is the run over" from the conversation's own submitting
 *  state, not from its own unmount, so every case has to place the
 *  conversation in the store the way `ChatView` does. */
const seedRun = (snapshot: MutableSnapshot, submitting: boolean) => {
  snapshot.set(store.conversationKeysAtom, [0]);
  snapshot.set(store.conversationByIndex(0), { conversationId: CONVO_ID } as never);
  getDefaultStore().set(isSubmittingFamily(0), submitting);
};

/** Publishes a drain wake-up the way `ChatForm` does, so the retry path runs
 *  against the real host rather than a mocked module. */
function RewakePublisher({ rewake, children }: { rewake: RewakeDrain; children: React.ReactNode }) {
  const { publishRewake } = useComposerRestoreHost();
  React.useEffect(() => {
    publishRewake(rewake);
    return () => publishRewake(null);
  }, [publishRewake, rewake]);
  return <>{children}</>;
}

/** Shows an approval mode the way a mounted composer does; `undefined` stands for no composer. */
function ModePublisher({ mode }: { mode?: CodeApprovalMode | null }) {
  const { publishApprovalMode } = useComposerRestoreHost();
  React.useEffect(
    () => (mode === undefined ? undefined : publishApprovalMode(mode)),
    [publishApprovalMode, mode],
  );
  return null;
}

/** The app's own pane reader, behind the settings context the hook reads it from. */
function PaneSettings({ children }: { children: React.ReactNode }) {
  const getPaneConversations = usePaneConversations();
  const settings = React.useMemo(
    () => ({ ...defaultChatSettings, getPaneConversations }),
    [getPaneConversations],
  );
  return <ChatSettingsContext.Provider value={settings}>{children}</ChatSettingsContext.Provider>;
}

function setup(
  initialize?: (snapshot: MutableSnapshot) => void,
  rewake?: RewakeDrain,
  shownMode?: CodeApprovalMode | null,
) {
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <RecoilRoot
        initializeState={(snapshot) => {
          seedRun(snapshot, true);
          initialize?.(snapshot);
        }}
      >
        <SteerHostTestProvider>
          <PaneSettings>
            <ComposerRestoreProvider>
              <ModePublisher mode={shownMode} />
              {rewake ? <RewakePublisher rewake={rewake}>{children}</RewakePublisher> : children}
            </ComposerRestoreProvider>
          </PaneSettings>
        </SteerHostTestProvider>
      </RecoilRoot>
    </QueryClientProvider>
  );
  return renderHook(
    () => ({
      recovery: useSteerRecovery(CONVO_ID),
      chips: useAtomValue(pendingSteersByConvoId(CONVO_ID)),
      queue: useAtomValue(queuedMessagesByConvoId(CONVO_ID)),
      applied: useAtomValue(appliedSteerIdsByConvoId(CONVO_ID)),
      accepted: useAtomValue(acceptedSteerClientIdsByConvoId(CONVO_ID)),
    }),
    { wrapper },
  );
}

beforeEach(() => {
  resetQueueFamilies();
  resetSteerFamilies();
});

afterEach(() => {
  mockRealSteerMutation = false;
  resetSubmitting(getDefaultStore());
});

describe('useSteerRecovery', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    getDefaultStore().set(pendingSteerCancelClientIdsFamily(CONVO_ID), []);
  });

  describe('retry', () => {
    it('marks the chip sending immediately', () => {
      mockMutateAsync.mockReturnValue(new Promise(() => undefined));
      const { result } = setup(() => {
        getDefaultStore().set(pendingSteersByConvoId(CONVO_ID), [
          { steerId: 'local-1', text: 'redo this', status: 'failed', createdAt: 5 },
        ]);
      });
      act(() => {
        result.current.recovery.retry('local-1');
      });
      expect(result.current.chips).toEqual([
        expect.objectContaining({ steerId: 'local-1', status: 'sending' }),
      ]);
    });

    it.each([
      ['takes the mode the composer shows now', 'fullAccess', 'ask', 'ask'],
      ['takes a mode the composer has gained', undefined, 'ask', 'ask'],
      ['sends no mode when the composer shows none', 'fullAccess', null, undefined],
      ['keeps its own mode while no composer is mounted', 'acceptEdits', undefined, 'acceptEdits'],
    ] as const)('%s', async (_case, sent, shown, expected) => {
      mockMutateAsync.mockRejectedValue(new Error('offline'));
      const { result } = setup(
        () => {
          getDefaultStore().set(pendingSteersByConvoId(CONVO_ID), [
            {
              steerId: 'local-1',
              text: 'redo this',
              status: 'failed',
              createdAt: 5,
              codeApprovalMode: sent,
            },
          ]);
        },
        undefined,
        shown,
      );
      act(() => result.current.recovery.retry('local-1'));
      await flush();
      expect(mockMutateAsync.mock.calls[0]?.[0].codeApprovalMode).toBe(expected);
      /** The row keeps the mode it was last sent under. */
      expect(result.current.chips).toEqual([
        expect.objectContaining({ steerId: 'local-1', status: 'failed' }),
      ]);
      expect(result.current.chips[0].codeApprovalMode).toBe(expected);
    });

    it('keeps the mode of its own pane when another pane of the chat closes', async () => {
      mockMutateAsync.mockReturnValue(new Promise(() => undefined));
      getDefaultStore().set(pendingSteersByConvoId(CONVO_ID), [
        {
          steerId: 'local-1',
          text: 'redo this',
          status: 'failed',
          createdAt: 5,
          codeApprovalMode: 'fullAccess',
        },
      ]);
      function Row() {
        const { retry } = useSteerRecovery(CONVO_ID);
        return <button aria-label="retry" onClick={() => retry('local-1')} />;
      }
      const panes = (isOtherOpen: boolean, isOldOpen: boolean) => (
        <QueryClientProvider client={queryClient}>
          <RecoilRoot>
            <SteerHostTestProvider>
              <ComposerRestoreProvider>
                {isOldOpen && <ModePublisher key="old" mode="fullAccess" />}
                <ModePublisher key="new" mode="ask" />
                <Row />
              </ComposerRestoreProvider>
              {isOtherOpen && (
                <ComposerRestoreProvider>
                  <ModePublisher mode="fullAccess" />
                </ComposerRestoreProvider>
              )}
            </SteerHostTestProvider>
          </RecoilRoot>
        </QueryClientProvider>
      );
      const { rerender, getByRole } = render(panes(true, true));
      /** The other pane closes, and so does a composer that this pane has replaced already. */
      rerender(panes(false, false));
      act(() => getByRole('button').click());
      expect(mockMutateAsync.mock.calls[0]?.[0].codeApprovalMode).toBe('ask');
    });

    it('does not retry an uncertain protocol-v1 delivery', () => {
      const { result } = setup(() => {
        getDefaultStore().set(pendingSteersByConvoId(CONVO_ID), [
          {
            steerId: 'legacy-uncertain',
            text: 'may already be committed',
            status: 'failed',
            deliveryUncertain: true,
            generationProtocolVersion: 1,
            createdAt: 5,
          },
        ]);
      });

      act(() => result.current.recovery.retry('legacy-uncertain'));

      expect(mockMutateAsync).not.toHaveBeenCalled();
      expect(result.current.chips).toEqual([
        expect.objectContaining({ steerId: 'legacy-uncertain', status: 'failed' }),
      ]);
    });

    it('swaps the local id for the server id on success, keeping it pending', async () => {
      mockMutateAsync.mockResolvedValue({
        steerId: 'srv-9',
        status: 'queued',
        position: 1,
        conversationId: CONVO_ID,
      });
      const { result } = setup(() => {
        getDefaultStore().set(pendingSteersByConvoId(CONVO_ID), [
          { steerId: 'local-1', text: 'redo this', status: 'failed', createdAt: 5 },
        ]);
      });
      act(() => {
        result.current.recovery.retry('local-1');
      });
      await flush();
      // The old local id must be gone entirely: leaving it behind is what let
      // the applied SteerPart and a stale pending copy render together.
      expect(result.current.chips).toEqual([
        expect.objectContaining({ steerId: 'srv-9', text: 'redo this', status: 'pending' }),
      ]);
    });

    it('settles a retry whose row unmounted before the server answered', async () => {
      mockRealSteerMutation = true;
      let answer: (result: unknown) => void = () => undefined;
      mockMutateAsync.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      const { result, unmount } = setup(() => {
        getDefaultStore().set(pendingSteersByConvoId(CONVO_ID), [
          { steerId: 'local-1', text: 'redo this', status: 'failed', createdAt: 5 },
        ]);
      });
      act(() => {
        result.current.recovery.retry('local-1');
      });
      unmount();

      answer({ steerId: 'srv-9', status: 'queued', position: 1, conversationId: CONVO_ID });
      await flush();

      expect(getDefaultStore().get(pendingSteersByConvoId(CONVO_ID))).toEqual([
        expect.objectContaining({ steerId: 'srv-9', text: 'redo this', status: 'pending' }),
      ]);
    });

    it('clears delivery uncertainty after an idempotent retry succeeds', async () => {
      mockMutateAsync.mockResolvedValue({
        steerId: 'srv-safe',
        status: 'queued',
        position: 1,
        conversationId: CONVO_ID,
      });
      const { result } = setup(() => {
        getDefaultStore().set(pendingSteersByConvoId(CONVO_ID), [
          {
            steerId: 'local-safe',
            text: 'retry safely',
            status: 'failed',
            deliveryUncertain: true,
            generationProtocolVersion: 2,
            createdAt: 5,
          },
        ]);
      });

      act(() => result.current.recovery.retry('local-safe'));
      await flush();

      expect(result.current.chips).toEqual([
        expect.objectContaining({ steerId: 'srv-safe', status: 'pending' }),
      ]);
      expect(result.current.chips[0].deliveryUncertain).toBeUndefined();
    });

    it('routes to the queue on NO_ACTIVE_RUN instead of marking it failed again', async () => {
      mockMutateAsync.mockRejectedValue({ response: { data: { code: 'NO_ACTIVE_RUN' } } });
      const { result } = setup(() => {
        getDefaultStore().set(pendingSteersByConvoId(CONVO_ID), [
          { steerId: 'local-2', text: 'too late', status: 'failed', createdAt: 7 },
        ]);
      });
      act(() => {
        result.current.recovery.retry('local-2');
      });
      await flush();
      expect(result.current.chips).toEqual([]);
      expect(result.current.queue).toEqual([
        expect.objectContaining({ id: 'local-2', text: 'too late' }),
      ]);
    });

    it('queues a refused steer without its old refusal, so it is sent by itself', async () => {
      mockMutateAsync.mockRejectedValue({ response: { data: { code: 'NO_ACTIVE_RUN' } } });
      const { result } = setup(() => {
        getDefaultStore().set(pendingSteersByConvoId(CONVO_ID), [
          {
            steerId: 'local-2',
            text: 'once more',
            status: 'failed',
            createdAt: 7,
            refusal: { plugin: 'guard', failed: false, canSend: true },
          },
        ]);
      });
      act(() => {
        result.current.recovery.retry('local-2');
      });
      await flush();
      expect(result.current.queue).toEqual([
        expect.objectContaining({ id: 'local-2', text: 'once more' }),
      ]);
      expect(result.current.queue[0]).not.toHaveProperty('needsExplicitSend');
    });

    /* A retry is kept out of the run-end sweep while it is `sending`, so a run
       that finished during the POST has already spent its drain signal on a
       queue this row was not in yet. Queueing it has to wake the drain. */
    it('wakes the queue drain when a late retry lands in the queue', async () => {
      mockMutateAsync.mockRejectedValue({ response: { data: { code: 'NO_ACTIVE_RUN' } } });
      const rewake = jest.fn();
      const { result } = setup(() => {
        getDefaultStore().set(pendingSteersByConvoId(CONVO_ID), [
          { steerId: 'local-late', text: 'after the end', status: 'failed', createdAt: 8 },
        ]);
      }, rewake);
      act(() => {
        result.current.recovery.retry('local-late');
      });
      await flush();
      expect(result.current.queue).toEqual([
        expect.objectContaining({ id: 'local-late', text: 'after the end' }),
      ]);
      expect(rewake).toHaveBeenCalledWith(CONVO_ID);
    });

    it('leaves the drain alone when a retry is accepted into a live run', async () => {
      mockMutateAsync.mockResolvedValue({ steerId: 'srv-live', preempt: false });
      const rewake = jest.fn();
      const { result } = setup(() => {
        getDefaultStore().set(pendingSteersByConvoId(CONVO_ID), [
          { steerId: 'local-live', text: 'still running', status: 'failed', createdAt: 9 },
        ]);
      }, rewake);
      act(() => {
        result.current.recovery.retry('local-live');
      });
      await flush();
      expect(result.current.queue).toEqual([]);
      expect(rewake).not.toHaveBeenCalled();
    });

    /* The user can hit Cancel while a retry POST is already on the wire. The
       marker the optimistic cancel arms has to be consulted when the POST
       settles: accepting its ack would inject words the user asked back, and
       clearing the marker without a deferred cancel loses them entirely. */
    describe('a cancel that raced the retry POST', () => {
      const armCancelMarker = (clientId: string) => {
        getDefaultStore().set(pendingSteerCancelClientIdsFamily(CONVO_ID), [clientId]);
      };

      it('returns the words instead of injecting them when the cancel wins', async () => {
        let settlePost: (value: unknown) => void = () => undefined;
        mockMutateAsync.mockReturnValue(new Promise((resolve) => (settlePost = resolve)));
        mockCancelSteer.mockResolvedValue({ removed: true });
        const rewake = jest.fn();
        let recovery: ReturnType<typeof useSteerRecovery> | undefined;
        let chips: unknown[] = [];
        let queue: unknown[] = [];
        let accepted: unknown[] = [];
        let cancelLikeTheUiDoes: () => void = () => undefined;
        function Tree() {
          recovery = useSteerRecovery(CONVO_ID);
          chips = useAtomValue(pendingSteersByConvoId(CONVO_ID));
          queue = useAtomValue(queuedMessagesByConvoId(CONVO_ID));
          accepted = useAtomValue(acceptedSteerClientIdsByConvoId(CONVO_ID));
          const setChips = useSetAtom(pendingSteersByConvoId(CONVO_ID));
          /* What the optimistic cancel does to a `sending` chip: hide it and
             arm the marker the deferred settle has to consult. */
          cancelLikeTheUiDoes = () =>
            setChips((prev) => prev.filter((chip) => chip.steerId !== 'local-race'));
          return null;
        }
        render(
          <ComposerRestoreProvider>
            <QueryClientProvider client={queryClient}>
              <RecoilRoot
                initializeState={(snapshot) => {
                  seedRun(snapshot, true);
                  getDefaultStore().set(pendingSteersByConvoId(CONVO_ID), [
                    {
                      steerId: 'local-race',
                      text: 'changed my mind',
                      status: 'failed',
                      createdAt: 4,
                    },
                  ]);
                }}
              >
                <SteerHostTestProvider>
                  <PaneSettings>
                    <RewakePublisher rewake={rewake}>
                      <Tree />
                    </RewakePublisher>
                  </PaneSettings>
                </SteerHostTestProvider>
              </RecoilRoot>
            </QueryClientProvider>
          </ComposerRestoreProvider>,
        );
        act(() => {
          recovery?.retry('local-race');
        });
        act(() => {
          cancelLikeTheUiDoes();
          armCancelMarker('local-race');
        });
        await act(async () => {
          settlePost({ steerId: 'srv-race', preempt: false });
        });
        await flush();
        expect(mockCancelSteer).toHaveBeenCalledWith(
          expect.objectContaining({ steerId: 'srv-race', clientSteerId: 'local-race' }),
        );
        /* The words came back through the queue, not the run: no chip was
           re-minted and no accepted id was recorded for the server steer. */
        expect(chips).toEqual([]);
        expect(queue).toEqual([
          expect.objectContaining({ id: 'srv-race', text: 'changed my mind' }),
        ]);
        expect(accepted).toEqual([]);
        expect(getDefaultStore().get(pendingSteerCancelClientIdsFamily(CONVO_ID))).toEqual([]);
      });

      it('settles the steer as live when the racing cancel lost', async () => {
        mockMutateAsync.mockResolvedValue({ steerId: 'srv-kept', preempt: false });
        mockCancelSteer.mockResolvedValue({ removed: false });
        const { result } = setup(() => {
          getDefaultStore().set(pendingSteersByConvoId(CONVO_ID), [
            { steerId: 'local-kept', text: 'still wanted', status: 'failed', createdAt: 4 },
          ]);
        });
        act(() => {
          result.current.recovery.retry('local-kept');
        });
        armCancelMarker('local-kept');
        await flush();
        await flush();
        expect(result.current.chips).toEqual([
          expect.objectContaining({ steerId: 'srv-kept', status: 'pending' }),
        ]);
        expect(result.current.queue).toEqual([]);
      });

      it('treats the steer as live when the racing cancel POST fails', async () => {
        mockMutateAsync.mockResolvedValue({ steerId: 'srv-unknown', preempt: false });
        mockCancelSteer.mockRejectedValue(new Error('network'));
        const { result } = setup(() => {
          getDefaultStore().set(pendingSteersByConvoId(CONVO_ID), [
            { steerId: 'local-unknown', text: 'unknown outcome', status: 'failed', createdAt: 4 },
          ]);
        });
        act(() => {
          result.current.recovery.retry('local-unknown');
        });
        armCancelMarker('local-unknown');
        await flush();
        await flush();
        expect(result.current.chips).toEqual([
          expect.objectContaining({ steerId: 'srv-unknown', status: 'pending' }),
        ]);
        expect(getDefaultStore().get(pendingSteerCancelClientIdsFamily(CONVO_ID))).toEqual([]);
      });

      /* The optimistic cancel removes the `sending` chip, and the failure path
         settles by mapping chips that still exist: without the chip back the
         words vanish, unsent and unqueued both. */
      it('keeps the words when the POST fails after the user cancelled', async () => {
        let rejectPost: (reason?: unknown) => void = () => undefined;
        mockMutateAsync.mockReturnValue(new Promise((_resolve, reject) => (rejectPost = reject)));
        let recovery: ReturnType<typeof useSteerRecovery> | undefined;
        let chips: unknown[] = [];
        let dropChip: () => void = () => undefined;
        const Tree = () => {
          recovery = useSteerRecovery(CONVO_ID);
          chips = useAtomValue(pendingSteersByConvoId(CONVO_ID));
          const setChips = useSetAtom(pendingSteersByConvoId(CONVO_ID));
          dropChip = () =>
            setChips((prev) => prev.filter((chip) => chip.steerId !== 'local-vanish'));
          return null;
        };
        render(
          <ComposerRestoreProvider>
            <QueryClientProvider client={queryClient}>
              <RecoilRoot
                initializeState={(snapshot) => {
                  seedRun(snapshot, true);
                  getDefaultStore().set(pendingSteersByConvoId(CONVO_ID), [
                    {
                      steerId: 'local-vanish',
                      text: 'do not lose me',
                      status: 'failed',
                      createdAt: 4,
                    },
                  ]);
                }}
              >
                <SteerHostTestProvider>
                  <PaneSettings>
                    <Tree />
                  </PaneSettings>
                </SteerHostTestProvider>
              </RecoilRoot>
            </QueryClientProvider>
          </ComposerRestoreProvider>,
        );
        act(() => {
          recovery?.retry('local-vanish');
        });
        act(() => {
          dropChip();
          armCancelMarker('local-vanish');
        });
        await act(async () => {
          rejectPost(new Error('network'));
        });
        await flush();
        expect(chips).toEqual([
          expect.objectContaining({ steerId: 'local-vanish', status: 'failed' }),
        ]);
        expect(getDefaultStore().get(pendingSteerCancelClientIdsFamily(CONVO_ID))).toEqual([]);
      });
    });

    /* Binding a queued retry to its durable receipt is a v2-only capability:
       a v1 server never parks the receipt, and the drain's explicit send dies
       mid-commit when the row points at machinery that is not there. */
    it('binds a queued retry ack to its receipt only under protocol v2', async () => {
      mockMutateAsync.mockResolvedValue({ steerId: 'srv-bound', preempt: false });
      const bind = async (generationProtocolVersion: 1 | 2) => {
        resetSteerFamilies();
        const { result, unmount } = setup(() => {
          getDefaultStore().set(isSubmittingFamily(0), false);
          getDefaultStore().set(pendingSteersByConvoId(CONVO_ID), [
            {
              steerId: `local-v${generationProtocolVersion}`,
              text: 'landed after the end',
              status: 'failed',
              createdAt: 4,
              generationProtocolVersion,
            },
          ]);
        });
        act(() => {
          result.current.recovery.retry(`local-v${generationProtocolVersion}`);
        });
        await flush();
        const row = result.current.queue[0];
        unmount();
        return row;
      };
      const v2Row = await bind(2);
      expect(v2Row).toEqual(
        expect.objectContaining({
          recoverySteerId: 'srv-bound',
          clientRequestId: expect.any(String),
        }),
      );
      const v1Row = await bind(1);
      expect(v1Row?.recoverySteerId).toBeUndefined();
      expect(v1Row?.clientRequestId).toBeUndefined();
    });

    /* RUN_REPLACED belongs with the rest: the retry pins `generationCreatedAt`
       to the chip's own generation, so once a newer run owns the conversation
       every retry earns that same 409 and Retry would be dead for good. */
    it('also routes to the queue on RUN_PAUSED / RUN_REPLACED / STEER_UNSUPPORTED / STEER_QUEUE_FULL', async () => {
      for (const code of ['RUN_PAUSED', 'RUN_REPLACED', 'STEER_UNSUPPORTED', 'STEER_QUEUE_FULL']) {
        /** Each code gets its own render; the queue lives in the shared default store. */
        resetQueueFamilies();
        mockMutateAsync.mockRejectedValue({ response: { data: { code } } });
        const { result } = setup(() => {
          getDefaultStore().set(pendingSteersByConvoId(CONVO_ID), [
            { steerId: `local-${code}`, text: code, status: 'failed', createdAt: 1 },
          ]);
        });
        act(() => {
          result.current.recovery.retry(`local-${code}`);
        });
        await flush();
        expect(result.current.queue).toEqual([expect.objectContaining({ id: `local-${code}` })]);
      }
    });

    it('marks delivery uncertain after an ambiguous retry error', async () => {
      mockMutateAsync.mockRejectedValue(new Error('network'));
      const { result } = setup(() => {
        getDefaultStore().set(pendingSteersByConvoId(CONVO_ID), [
          { steerId: 'local-3', text: 'network flake', status: 'failed', createdAt: 1 },
        ]);
      });
      act(() => {
        result.current.recovery.retry('local-3');
      });
      await flush();
      expect(result.current.chips).toEqual([
        expect.objectContaining({
          steerId: 'local-3',
          status: 'failed',
          deliveryUncertain: true,
        }),
      ]);
      expect(result.current.queue).toEqual([]);
    });

    it('keeps a definite retry rejection ordinary', async () => {
      mockMutateAsync.mockRejectedValue({ response: { status: 400 } });
      const { result } = setup(() => {
        getDefaultStore().set(pendingSteersByConvoId(CONVO_ID), [
          {
            steerId: 'local-rejected',
            text: 'rejected',
            status: 'failed',
            deliveryUncertain: true,
            generationProtocolVersion: 2,
            createdAt: 1,
          },
        ]);
      });

      act(() => result.current.recovery.retry('local-rejected'));
      await flush();

      expect(result.current.chips[0]).toEqual(
        expect.objectContaining({ steerId: 'local-rejected', status: 'failed' }),
      );
      expect(result.current.chips[0].deliveryUncertain).toBeUndefined();
    });

    /* A retry's ack tends to land right as the run ends, which is also when
       the block this hook lives in unmounts. Whether the words go to the queue
       turns on the run, not on the unmount. */
    const lateAck = async (endRun: boolean) => {
      let settle: (value: unknown) => void = () => undefined;
      mockMutateAsync.mockReturnValue(new Promise((resolve) => (settle = resolve)));

      let recovery: ReturnType<typeof useSteerRecovery> | undefined;
      let setSubmitting: ((value: boolean) => void) | undefined;
      let chips: unknown[] = [];
      let queue: unknown[] = [];
      const Recovery = () => {
        recovery = useSteerRecovery(CONVO_ID);
        return null;
      };
      /* Outlives the run, the way the store does: the hook's own tree goes
         away while the conversation's state stays behind to be read. */
      const Observer = () => {
        chips = useAtomValue(pendingSteersByConvoId(CONVO_ID));
        queue = useAtomValue(queuedMessagesByConvoId(CONVO_ID));
        setSubmitting = useSetAtom(isSubmittingFamily(0));
        return null;
      };
      const Tree = ({ live }: { live: boolean }) => (
        <QueryClientProvider client={queryClient}>
          <RecoilRoot
            initializeState={(snapshot) => {
              seedRun(snapshot, true);
              getDefaultStore().set(pendingSteersByConvoId(CONVO_ID), [
                { steerId: 'local-late', text: 'landed too late', status: 'failed', createdAt: 3 },
              ]);
            }}
          >
            <SteerHostTestProvider>
              <PaneSettings>
                <Observer />
                {live && <Recovery />}
              </PaneSettings>
            </SteerHostTestProvider>
          </RecoilRoot>
        </QueryClientProvider>
      );

      const { rerender } = render(<Tree live={true} />);
      act(() => {
        recovery?.retry('local-late');
      });
      expect(chips).toEqual([expect.objectContaining({ status: 'sending' })]);

      if (endRun) {
        act(() => setSubmitting?.(false));
      }
      rerender(<Tree live={false} />);
      await act(async () => {
        settle({ steerId: 'srv-late', status: 'queued', position: 1, conversationId: CONVO_ID });
      });

      return { chips, queue };
    };

    it('queues a retry whose ack lands after the run ended', async () => {
      const { chips, queue } = await lateAck(true);
      expect(chips).toEqual([]);
      expect(queue).toEqual([expect.objectContaining({ id: 'srv-late', text: 'landed too late' })]);
    });

    /* Navigating away unmounts the same block while the resumable run carries
       on, and the server will still inject the accepted steer. Queueing it as
       a follow-up here is what sent the same words twice. */
    it('leaves the ack pending when the block unmounts on a still-live run', async () => {
      const { chips, queue } = await lateAck(false);
      expect(chips).toEqual([expect.objectContaining({ steerId: 'srv-late', status: 'pending' })]);
      expect(queue).toEqual([]);
    });

    /* Navigating to another chat swaps the conversation held in the index slot,
       so the run this steer belongs to is in no slot at all. Absence is not an
       ending: the server is still injecting the accepted steer, and reading the
       empty scan as "run over" queued the same words a second time. */
    it('leaves the ack pending when the user has navigated to another chat', async () => {
      let settle: (value: unknown) => void = () => undefined;
      mockMutateAsync.mockReturnValue(new Promise((resolve) => (settle = resolve)));

      let recovery: ReturnType<typeof useSteerRecovery> | undefined;
      let navigateAway: (() => void) | undefined;
      let chips: unknown[] = [];
      let queue: unknown[] = [];
      const Tree = () => {
        recovery = useSteerRecovery(CONVO_ID);
        chips = useAtomValue(pendingSteersByConvoId(CONVO_ID));
        queue = useAtomValue(queuedMessagesByConvoId(CONVO_ID));
        const setConvo = useSetRecoilState(store.conversationByIndex(0));
        navigateAway = () => setConvo({ conversationId: 'a-different-chat' } as never);
        return null;
      };

      render(
        <QueryClientProvider client={queryClient}>
          <RecoilRoot
            initializeState={(snapshot) => {
              seedRun(snapshot, true);
              getDefaultStore().set(pendingSteersByConvoId(CONVO_ID), [
                { steerId: 'local-nav', text: 'still running', status: 'failed', createdAt: 2 },
              ]);
            }}
          >
            <SteerHostTestProvider>
              <PaneSettings>
                <Tree />
              </PaneSettings>
            </SteerHostTestProvider>
          </RecoilRoot>
        </QueryClientProvider>,
      );

      act(() => {
        recovery?.retry('local-nav');
      });
      act(() => navigateAway?.());
      await act(async () => {
        settle({ steerId: 'srv-nav', status: 'queued', position: 1, conversationId: CONVO_ID });
      });

      expect(chips).toEqual([expect.objectContaining({ steerId: 'srv-nav', status: 'pending' })]);
      expect(queue).toEqual([]);
    });

    /* Comparison mode can hold the same conversation in two panes. An idle
       first pane says nothing while the pane that owns the run is still
       submitting: reading it as the end queued the accepted steer a second time. */
    it('leaves the ack pending while any pane holding the conversation is still running', async () => {
      let settle: (value: unknown) => void = () => undefined;
      mockMutateAsync.mockReturnValue(new Promise((resolve) => (settle = resolve)));
      const { result } = setup((snapshot) => {
        snapshot.set(store.conversationKeysAtom, [0, 1]);
        snapshot.set(store.conversationByIndex(1), { conversationId: CONVO_ID } as never);
        getDefaultStore().set(isSubmittingFamily(0), false);
        getDefaultStore().set(isSubmittingFamily(1), true);
        getDefaultStore().set(pendingSteersByConvoId(CONVO_ID), [
          { steerId: 'local-pane', text: 'second pane owns it', status: 'failed', createdAt: 4 },
        ]);
      });

      act(() => {
        result.current.recovery.retry('local-pane');
      });
      await act(async () => {
        settle({ steerId: 'srv-pane', status: 'queued', position: 1, conversationId: CONVO_ID });
      });

      expect(result.current.chips).toEqual([
        expect.objectContaining({ steerId: 'srv-pane', status: 'pending' }),
      ]);
      expect(result.current.queue).toEqual([]);
    });

    /* An interrupt-steer that failed has to retry AS an interrupt: resent as an
       ordinary steer it lands at the run's next tool step instead of sealing the
       stream, which is not the action the chip says it is. */
    it('resubmits a failed interrupt-steer as an interrupt', async () => {
      mockMutateAsync.mockResolvedValue({
        steerId: 'srv-preempt',
        status: 'queued',
        position: 1,
        conversationId: CONVO_ID,
        preempt: true,
      });
      const { result } = setup(() => {
        getDefaultStore().set(pendingSteersByConvoId(CONVO_ID), [
          {
            steerId: 'local-preempt',
            text: 'stop and read this',
            status: 'failed',
            createdAt: 6,
            preempt: true,
          },
        ]);
      });
      act(() => {
        result.current.recovery.retry('local-preempt');
      });
      await flush();
      expect(mockMutateAsync).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'stop and read this', preempt: true }),
      );
      expect(result.current.chips).toEqual([
        expect.objectContaining({ steerId: 'srv-preempt', preempt: true }),
      ]);
    });

    it('leaves an ordinary steer non-preempting on retry', async () => {
      mockMutateAsync.mockResolvedValue({
        steerId: 'srv-plain',
        status: 'queued',
        position: 1,
        conversationId: CONVO_ID,
      });
      const { result } = setup(() => {
        getDefaultStore().set(pendingSteersByConvoId(CONVO_ID), [
          { steerId: 'local-plain', text: 'just a steer', status: 'failed', createdAt: 6 },
        ]);
      });
      act(() => {
        result.current.recovery.retry('local-plain');
      });
      await flush();
      expect(mockMutateAsync).toHaveBeenCalledWith(expect.not.objectContaining({ preempt: true }));
    });

    /* Capability degradation is a relabel, never an error: a server without the
       seal still queues the steer and echoes `preempt: false`. */
    it('follows the server down to an ordinary steer when the seal was not armed', async () => {
      mockMutateAsync.mockResolvedValue({
        steerId: 'srv-degraded',
        status: 'queued',
        position: 1,
        conversationId: CONVO_ID,
        preempt: false,
      });
      const { result } = setup(() => {
        getDefaultStore().set(pendingSteersByConvoId(CONVO_ID), [
          {
            steerId: 'local-degraded',
            text: 'seal it',
            status: 'failed',
            createdAt: 6,
            preempt: true,
          },
        ]);
      });
      act(() => {
        result.current.recovery.retry('local-degraded');
      });
      await flush();
      expect(result.current.chips).toEqual([
        expect.objectContaining({ steerId: 'srv-degraded', status: 'pending', preempt: false }),
      ]);
    });

    /* The picks the message was written with have to survive the retry, or the
       words are re-sent without the quotes and skills they referred to. */
    it('carries the quotes and skills the steer was written with', async () => {
      mockMutateAsync.mockResolvedValue({
        steerId: 'srv-ctx',
        status: 'queued',
        position: 1,
        conversationId: CONVO_ID,
      });
      const { result } = setup(() => {
        getDefaultStore().set(pendingSteersByConvoId(CONVO_ID), [
          {
            steerId: 'local-ctx',
            text: 'about that quote',
            status: 'failed',
            createdAt: 4,
            quotes: ['carried quote'],
            manualSkills: ['carried-skill'],
          },
        ]);
      });
      act(() => {
        result.current.recovery.retry('local-ctx');
      });
      await flush();
      expect(mockMutateAsync).toHaveBeenCalledWith(
        expect.objectContaining({ quotes: ['carried quote'] }),
      );
      expect(result.current.chips).toEqual([
        expect.objectContaining({
          steerId: 'srv-ctx',
          quotes: ['carried quote'],
          manualSkills: ['carried-skill'],
        }),
      ]);
    });

    /* The identity fields are what make a retry safe. Without `clientSteerId`
       the server cannot dedupe a POST that already committed, so an uncertain
       transport applies the same words twice; without `generationCreatedAt` the
       retry targets whichever turn currently occupies the conversation-scoped
       stream id rather than the one the chip belongs to. The composer's retry
       has always sent both, and the in-thread one sent neither. */
    it('posts the same identity fields the composer retry sends', async () => {
      mockMutateAsync.mockResolvedValue({
        steerId: 'srv-id',
        status: 'queued',
        position: 1,
        conversationId: CONVO_ID,
      });
      const { result } = setup(() => {
        getDefaultStore().set(pendingSteersByConvoId(CONVO_ID), [
          {
            steerId: 'local-id',
            text: 'pin me to my generation',
            status: 'failed',
            createdAt: 8,
            generationCreatedAt: 4242,
          },
        ]);
      });
      act(() => {
        result.current.recovery.retry('local-id');
      });
      await flush();
      expect(mockMutateAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          conversationId: CONVO_ID,
          clientSteerId: 'local-id',
          generationCreatedAt: 4242,
        }),
      );
    });

    /* A chip that was already acknowledged once carries the client id the
       server knows it by; retrying under its server id instead would defeat the
       dedupe the field exists for. */
    it('keeps the client id an earlier ack already assigned', async () => {
      mockMutateAsync.mockResolvedValue({
        steerId: 'srv-again',
        status: 'queued',
        position: 1,
        conversationId: CONVO_ID,
      });
      const { result } = setup(() => {
        getDefaultStore().set(pendingSteersByConvoId(CONVO_ID), [
          {
            steerId: 'srv-known',
            clientSteerId: 'local-known',
            text: 'second attempt',
            status: 'failed',
            createdAt: 9,
          },
        ]);
      });
      act(() => {
        result.current.recovery.retry('srv-known');
      });
      await flush();
      expect(mockMutateAsync).toHaveBeenCalledWith(
        expect.objectContaining({ clientSteerId: 'local-known' }),
      );
    });

    /* The ack is resolved by the one implementation the composer also uses, so
       these cover rules this hook used to approximate on its own. */
    describe('consolidated ack resolution', () => {
      const ack = (steerId: string) => ({
        steerId,
        status: 'queued',
        position: 1,
        conversationId: CONVO_ID,
      });

      /* A replacement generation already owns the conversation, so no apply
         event for the source generation is ever coming, even though the chat
         is still submitting and looks live. */
      it('queues an ack whose source generation was replaced', async () => {
        mockMutateAsync.mockResolvedValue(ack('srv-epoch'));
        const { result } = setup(() => {
          getDefaultStore().set(activeGenerationCreatedAtByConvoId(CONVO_ID), 900);
          getDefaultStore().set(pendingSteersByConvoId(CONVO_ID), [
            {
              steerId: 'local-epoch',
              text: 'older generation',
              status: 'failed',
              createdAt: 2,
              generationCreatedAt: 100,
            },
          ]);
        });
        act(() => {
          result.current.recovery.retry('local-epoch');
        });
        await flush();
        expect(result.current.chips).toEqual([]);
        expect(result.current.queue).toEqual([
          expect.objectContaining({ id: 'srv-epoch', text: 'older generation' }),
        ]);
      });

      /* The steer is still aimed at the generation that owns the conversation,
         so the server will inject it and the chip waits for that event. */
      it('keeps an ack pending while its own generation is still the active one', async () => {
        mockMutateAsync.mockResolvedValue(ack('srv-live'));
        const { result } = setup(() => {
          getDefaultStore().set(activeGenerationCreatedAtByConvoId(CONVO_ID), 100);
          getDefaultStore().set(pendingSteersByConvoId(CONVO_ID), [
            {
              steerId: 'local-live',
              text: 'same generation',
              status: 'failed',
              createdAt: 2,
              generationCreatedAt: 100,
            },
          ]);
        });
        act(() => {
          result.current.recovery.retry('local-live');
        });
        await flush();
        expect(result.current.chips).toEqual([
          expect.objectContaining({ steerId: 'srv-live', status: 'pending' }),
        ]);
        expect(result.current.queue).toEqual([]);
      });

      /* `on_steer_applied` rides the SSE and can land before the HTTP response.
         Minting a pending chip then strands it forever, and queueing the words
         sends them a second time: the resolver must do neither. */
      it('drops the chip without queueing when the apply event beat the ack', async () => {
        mockMutateAsync.mockResolvedValue(ack('srv-applied'));
        const { result } = setup(() => {
          getDefaultStore().set(isSubmittingFamily(0), false);
          getDefaultStore().set(appliedSteerIdsByConvoId(CONVO_ID), ['srv-applied']);
          getDefaultStore().set(pendingSteersByConvoId(CONVO_ID), [
            { steerId: 'local-applied', text: 'already injected', status: 'failed', createdAt: 3 },
          ]);
        });
        act(() => {
          result.current.recovery.retry('local-applied');
        });
        await flush();
        expect(result.current.chips).toEqual([]);
        expect(result.current.queue).toEqual([]);
      });

      /* Server ownership is recorded whatever the outcome, so a duplicate ack
         for the same attempt cannot re-mint a chip that was already settled. */
      it('records the accepted client id', async () => {
        mockMutateAsync.mockResolvedValue(ack('srv-accepted'));
        const { result } = setup(() => {
          getDefaultStore().set(pendingSteersByConvoId(CONVO_ID), [
            { steerId: 'local-accepted', text: 'note the id', status: 'failed', createdAt: 4 },
          ]);
        });
        act(() => {
          result.current.recovery.retry('local-accepted');
        });
        await flush();
        expect(result.current.accepted).toEqual(['local-accepted']);
      });
    });

    it('no-ops when the steer id is no longer pending', () => {
      const { result } = setup();
      act(() => {
        result.current.recovery.retry('missing');
      });
      expect(mockMutateAsync).not.toHaveBeenCalled();
    });
  });

  describe('sendAsNew', () => {
    it('does not reroute an uncertain protocol-v1 delivery', () => {
      const { result } = setup(() => {
        getDefaultStore().set(pendingSteersByConvoId(CONVO_ID), [
          {
            steerId: 'legacy-uncertain',
            text: 'may already be committed',
            status: 'failed',
            deliveryUncertain: true,
            generationProtocolVersion: 1,
            createdAt: 0,
          },
        ]);
      });

      act(() => result.current.recovery.sendAsNew('legacy-uncertain'));

      expect(result.current.chips).toHaveLength(1);
      expect(result.current.queue).toEqual([]);
    });

    it('does not reroute an uncertain protocol-v2 delivery as a new turn', () => {
      const { result } = setup(() => {
        getDefaultStore().set(pendingSteersByConvoId(CONVO_ID), [
          {
            steerId: 'modern-uncertain',
            text: 'retry only under the same id',
            status: 'failed',
            deliveryUncertain: true,
            generationProtocolVersion: 2,
            createdAt: 0,
          },
        ]);
      });

      act(() => result.current.recovery.sendAsNew('modern-uncertain'));

      expect(result.current.chips).toHaveLength(1);
      expect(result.current.queue).toEqual([]);
    });

    it('moves the chip to the queue, merged chronologically with existing items', () => {
      const { result } = setup(() => {
        getDefaultStore().set(pendingSteersByConvoId(CONVO_ID), [
          { steerId: 's-old', text: 'older failed steer', status: 'failed', createdAt: 0 },
        ]);
        getDefaultStore().set(queuedMessagesByConvoId(CONVO_ID), [
          { id: 'existing', text: 'first', createdAt: 1 },
        ]);
      });
      act(() => {
        result.current.recovery.sendAsNew('s-old');
      });
      expect(result.current.chips).toEqual([]);
      // Chronological merge (not blind-append): the older steer sorts ahead
      // of the already-queued, later item.
      expect(result.current.queue.map((item) => item.id)).toEqual(['s-old', 'existing']);
    });

    it('records the id in appliedSteerIds so a late ACK cannot re-mint the chip', () => {
      const { result } = setup(() => {
        getDefaultStore().set(pendingSteersByConvoId(CONVO_ID), [
          { steerId: 's-late', text: 'send me', status: 'failed', createdAt: 1 },
        ]);
      });
      act(() => {
        result.current.recovery.sendAsNew('s-late');
      });
      expect(result.current.applied).toEqual(['s-late']);
    });
  });
});
