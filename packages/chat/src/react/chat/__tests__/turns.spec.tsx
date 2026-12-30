/**
 * @jest-environment jsdom
 */
import React from 'react';
import { createStore, Provider } from 'jotai';
import { renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  Tools,
  QueryKeys,
  Constants,
  createPayload,
  Providers,
  EModelEndpoint,
  CODE_ENVIRONMENT_DECISION_VERSION,
} from 'librechat-data-provider';
import type { Agent, TMessage, TSubmission, TConversation } from 'librechat-data-provider';
import type { CodeEnvironmentStatusSnapshot, ExtendedFile } from '../../../core';
import type { ChatTurnsParams, TurnServices } from '../host';
import {
  getReasoningStateKey,
  pendingQuotesByConvoId,
  pendingRepliesByConvoId,
  pendingManualSkillsByConvoId,
  pendingReasoningOverrideFamily,
} from '../../composer';
import {
  submissionStartFamily,
  showStopButtonByIndex,
  launchedConversationFamily,
} from '../../generation';
import { createTurnServices, createTurnCodeInputs } from '../__fixtures__/services';
import { submitFromComposer } from '../../../components/composer/submit';
import { siblingIdxFamily, siblingKey } from '../../thread';
import { activeUsageResponseIdFamily } from '../../usage';
import { formatPastedText } from '../../../core/files';
import { isSubmittingFamily } from '../../submission';
import { useTurns } from '../turns';

const conversationId = 'conversation-1';

const user: TMessage = {
  messageId: 'user-1',
  parentMessageId: Constants.NO_PARENT as string,
  conversationId,
  text: 'Hello',
  sender: 'User',
  isCreatedByUser: true,
  manualSkills: ['skill-a'],
  quotes: ['quote-a'],
};

const response: TMessage = {
  messageId: 'response-1',
  parentMessageId: 'user-1',
  conversationId,
  text: 'Hi',
  sender: 'Assistant',
  isCreatedByUser: false,
  createdAt: '2026-10-28T00:00:00.000Z',
};

const agentsConversation: TConversation = {
  conversationId,
  endpoint: EModelEndpoint.agents,
  agent_id: 'agent-1',
  title: null,
  createdAt: '2026-10-28T00:00:00.000Z',
  updatedAt: '2026-10-28T00:00:00.000Z',
};

const reasoning = { key: 'reasoning_effort', value: 'high' } as NonNullable<
  TMessage['reasoningOverride']
>;

function setup({
  conversation = agentsConversation,
  messages = [user, response] as TMessage[] | null,
  latestMessage = response,
  files = new Map<string, ExtendedFile>(),
  services = createTurnServices(),
  agent,
  isSubmitting = false,
  revalidating = false,
}: {
  conversation?: TConversation | null;
  /** `null` stands for history that has not loaded. */
  messages?: TMessage[] | null;
  latestMessage?: TMessage | null;
  files?: Map<string, ExtendedFile>;
  services?: TurnServices;
  /** The saved agent cached for the conversation's `agent_id`. */
  agent?: Partial<Agent>;
  isSubmitting?: boolean;
  /** The cached history is mid-refetch and older than a locally written tail. */
  revalidating?: boolean;
} = {}) {
  const store = createStore();
  const queryClient = new QueryClient();
  if (agent != null) {
    queryClient.setQueryData([QueryKeys.agent, conversation?.agent_id], agent);
  }
  if (revalidating) {
    const key = [QueryKeys.messages, conversationId];
    queryClient.setQueryData(key, messages ?? [], { updatedAt: Date.now() - 60_000 });
    void queryClient.invalidateQueries({ queryKey: key, refetchType: 'none' });
    const query = queryClient.getQueryCache().find(key);
    query?.setState({ fetchStatus: 'fetching' });
  }
  let submission: TSubmission | null = null;
  let current = conversation;
  const written: TMessage[][] = [];
  const params: ChatTurnsParams = {
    index: 0,
    files,
    setFiles: jest.fn(),
    getMessages: () => messages ?? undefined,
    setMessages: (next) => written.push(next),
    isSubmitting,
    conversation,
    getLatestMessage: () => latestMessage,
    setSubmission: (next) => {
      submission = typeof next === 'function' ? next(submission) : next;
    },
    setConversation: (next) => {
      current = typeof next === 'function' ? next(current) : next;
    },
  };
  const { result } = renderHook(() => useTurns(params, services), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={queryClient}>
        <Provider store={store}>{children}</Provider>
      </QueryClientProvider>
    ),
  });
  return {
    store,
    params,
    services,
    written,
    turns: result.current,
    submission: () => submission,
    conversation: () => current,
  };
}

describe('useTurns', () => {
  it('publishes the turn and marks the pane submitting', () => {
    const chat = setup();

    expect(chat.turns.ask({ text: '  Next  ' })).toBeUndefined();

    const submission = chat.submission();
    expect(submission?.userMessage).toMatchObject({ text: 'Next', parentMessageId: 'response-1' });
    expect(chat.written).toHaveLength(1);
    expect(chat.written[0].map((message) => message.messageId)).toEqual([
      'user-1',
      'response-1',
      submission?.userMessage.messageId,
      submission?.initialResponse?.messageId,
    ]);
    expect(chat.store.get(isSubmittingFamily(0))).toBe(true);
    expect(chat.store.get(activeUsageResponseIdFamily(conversationId))).toBe(
      submission?.initialResponse?.messageId,
    );
    expect(chat.store.get(launchedConversationFamily(0))).toBe(submission?.conversation);
  });

  it('leaves all turn state untouched until the host permits the send', () => {
    const canSubmit = jest.fn(() => false);
    const readCodeInputs = jest.fn(() => createTurnCodeInputs());
    const getRouteProjectId = jest.fn(() => null);
    const files = new Map<string, ExtendedFile>([
      ['temp-1', { file_id: 'file-1', temp_file_id: 'temp-1', progress: 1, size: 1 }],
    ]);
    const chat = setup({
      files,
      services: createTurnServices({ canSubmit, readCodeInputs, getRouteProjectId }),
      agent: { provider: EModelEndpoint.openAI, model: 'gpt-5' },
    });
    const reasoningKey = getReasoningStateKey(conversationId, 0);
    chat.store.set(pendingManualSkillsByConvoId(conversationId), ['queued-skill']);
    chat.store.set(pendingQuotesByConvoId(conversationId), ['queued-quote']);
    chat.store.set(pendingReasoningOverrideFamily(reasoningKey), reasoning);
    chat.store.set(showStopButtonByIndex(0), true);
    const start = chat.store.get(submissionStartFamily(0));
    const launched = chat.store.get(launchedConversationFamily(0));
    const activeUsage = chat.store.get(activeUsageResponseIdFamily(conversationId));
    const cacheWrites = jest.fn();
    const stopObserving = chat.store.sub(launchedConversationFamily(0), cacheWrites);

    expect(chat.turns.ask({ text: 'Next' })).toBe(false);
    expect(canSubmit).toHaveBeenCalledWith(agentsConversation);
    expect(readCodeInputs).not.toHaveBeenCalled();
    expect(getRouteProjectId).not.toHaveBeenCalled();
    expect(chat.submission()).toBeNull();
    expect(chat.conversation()).toBe(agentsConversation);
    expect(chat.written).toEqual([]);
    expect(cacheWrites).not.toHaveBeenCalled();
    expect(chat.services.openNewChat).not.toHaveBeenCalled();
    expect(chat.services.releaseFiles).not.toHaveBeenCalled();
    expect(chat.services.clearFilesToDelete).not.toHaveBeenCalled();
    expect(chat.params.setFiles).not.toHaveBeenCalled();
    expect(chat.store.get(isSubmittingFamily(0))).toBe(false);
    expect(chat.store.get(showStopButtonByIndex(0))).toBe(true);
    expect(chat.store.get(submissionStartFamily(0))).toBe(start);
    expect(chat.store.get(launchedConversationFamily(0))).toBe(launched);
    expect(chat.store.get(activeUsageResponseIdFamily(conversationId))).toBe(activeUsage);
    expect(chat.store.get(pendingManualSkillsByConvoId(conversationId))).toEqual(['queued-skill']);
    expect(chat.store.get(pendingQuotesByConvoId(conversationId))).toEqual(['queued-quote']);
    expect(chat.store.get(pendingReasoningOverrideFamily(reasoningKey))).toEqual(reasoning);

    canSubmit.mockReturnValue(true);
    expect(chat.turns.ask({ text: 'Next' })).toBeUndefined();
    expect(readCodeInputs).toHaveBeenCalledTimes(1);
    expect(chat.written).toHaveLength(1);
    expect(chat.submission()?.userMessage).toMatchObject({
      text: 'Next',
      manualSkills: ['queued-skill'],
      quotes: ['queued-quote'],
      reasoningOverride: reasoning,
    });
    expect(chat.store.get(isSubmittingFamily(0))).toBe(true);
    expect(chat.services.releaseFiles).toHaveBeenCalled();
    expect(chat.services.clearFilesToDelete).toHaveBeenCalled();
    stopObserving();
  });

  it('sends replies to quoted passages as text, alone or with a message, once', () => {
    const chat = setup();
    const repliesAtom = pendingRepliesByConvoId(conversationId);
    chat.store.set(repliesAtom, [{ quote: 'passage', reply: 'reply' }]);
    chat.store.set(pendingQuotesByConvoId(conversationId), ['bare']);

    /** An edited message that is sent again is not theirs to go out with. */
    chat.turns.ask({ text: 'edited' }, { overrideFiles: [], overrideQuotes: [] });
    expect(chat.submission()?.userMessage?.text).toBe('edited');
    expect(chat.store.get(repliesAtom)).toHaveLength(1);

    const next = setup();
    next.store.set(repliesAtom, [{ quote: 'passage', reply: 'reply' }]);
    next.store.set(pendingQuotesByConvoId(conversationId), ['bare']);
    expect(next.turns.ask({ text: '' })).toBeUndefined();
    expect(next.submission()?.userMessage).toMatchObject({
      text: '> passage\n\nreply',
      quotes: ['bare'],
    });
    expect(next.store.get(repliesAtom)).toEqual([]);
  });

  it('refuses a second send inside the same task', () => {
    const chat = setup();

    chat.turns.ask({ text: 'first' });

    expect(chat.turns.ask({ text: 'second' })).toBe(false);
    expect(chat.written).toHaveLength(1);
  });

  it.each<[string, Parameters<typeof setup>[0]]>([
    ['while submitting', { isSubmitting: true }],
    ['before the history loads', { messages: null }],
    ['while the history revalidates', { revalidating: true }],
    [
      'while a code workspace recovery is pending',
      {
        services: createTurnServices({
          readCodeInputs: () => createTurnCodeInputs({ recoveryPending: true }),
        }),
      },
    ],
    [
      'onto a preliminary response',
      { latestMessage: { ...response, messageId: 'pending_', createdAt: undefined } },
    ],
  ])('refuses to send %s', (_label, options) => {
    const chat = setup(options);

    expect(chat.turns.ask({ text: 'Next' })).toBe(false);
    expect(chat.submission()).toBeNull();
    expect(chat.written).toHaveLength(0);
  });

  it('refuses an empty draft but sends attached files alone', () => {
    const files = new Map<string, ExtendedFile>([
      ['temp-1', { file_id: 'file-1', temp_file_id: 'temp-1', progress: 1, size: 1 }],
    ]);
    expect(setup().turns.ask({ text: '   ' })).toBe(false);

    const chat = setup({ files });
    chat.turns.ask({ text: '' });

    expect(chat.submission()?.userMessage.files).toEqual([
      expect.objectContaining({ file_id: 'file-1' }),
    ]);
    expect(chat.services.releaseFiles).toHaveBeenCalledWith(['temp-1', 'file-1', 'temp-1']);
    expect(chat.params.setFiles).toHaveBeenCalledWith(new Map());
    expect(chat.services.clearFilesToDelete).toHaveBeenCalled();
  });

  it.each<[string, () => string, string]>([
    ['UTF-8', () => '🍊'.repeat(800_000), ''],
    ['JSON escaping', () => '\u0000"\\'.repeat(320_000), ''],
    ['Markdown fences', () => '`'.repeat(1_050_000), ''],
    ['other request fields', () => 'a'.repeat(3_000_000), 'é'.repeat(80_000)],
  ])(
    'preserves an oversized paste and sends it as an attachment after upload (%s)',
    (_label, makePaste, quote) => {
      const paste = makePaste();
      const file: ExtendedFile = {
        file_id: 'pending-paste',
        type: 'text/plain',
        pastedText: paste,
        progress: 0.5,
        size: new TextEncoder().encode(paste).length,
      };
      const files = new Map([[file.file_id, file]]);
      const cancelUploads = jest.fn();
      const discardFiles = jest.fn();
      const notifyPasteTooLarge = jest.fn();
      const chat = setup({
        files,
        agent: { provider: EModelEndpoint.openAI, model: 'gpt-5' },
        services: createTurnServices({ cancelUploads, discardFiles, notifyPasteTooLarge }),
      });
      const skillsAtom = pendingManualSkillsByConvoId(conversationId);
      const quotesAtom = pendingQuotesByConvoId(conversationId);
      const reasoningAtom = pendingReasoningOverrideFamily(getReasoningStateKey(conversationId, 0));
      chat.store.set(skillsAtom, ['draft-skill']);
      chat.store.set(quotesAtom, [quote || 'draft-quote']);
      chat.store.set(reasoningAtom, reasoning);
      const draft = { text: 'Review this' };
      const reset = jest.fn();
      const submitMessage = (message: typeof draft) => {
        const sent = chat.turns.ask(message);
        if (sent !== false) reset();
        return sent;
      };
      const route = {
        answerMode: { active: false, submitText: jest.fn() },
        steering: { duringRunActive: false, submitDuringRun: jest.fn() },
        submitMessage,
        reset,
      };

      expect(submitFromComposer(route, draft)).toBe(false);
      expect(notifyPasteTooLarge).toHaveBeenCalledTimes(1);
      expect(reset).not.toHaveBeenCalled();
      expect(chat.submission()).toBeNull();
      expect(chat.written).toEqual([]);
      expect(chat.store.get(isSubmittingFamily(0))).toBe(false);
      expect(chat.store.get(skillsAtom)).toEqual(['draft-skill']);
      expect(chat.store.get(quotesAtom)).toEqual([quote || 'draft-quote']);
      expect(chat.store.get(reasoningAtom)).toEqual(reasoning);
      for (const effect of [
        cancelUploads,
        discardFiles,
        chat.services.releaseFiles,
        chat.services.clearFilesToDelete,
        chat.params.setFiles,
        chat.services.openNewChat,
      ]) {
        expect(effect).not.toHaveBeenCalled();
      }
      expect(files.get('pending-paste')).toBe(file);

      files.set('pending-paste', {
        ...file,
        file_id: 'uploaded-paste',
        progress: 1,
        filepath: '/paste.txt',
      });
      expect(submitFromComposer(route, draft)).toBeUndefined();
      expect(reset).toHaveBeenCalledTimes(1);
      expect(cancelUploads).not.toHaveBeenCalled();
      expect(chat.params.setFiles).toHaveBeenCalledWith(new Map());
      expect(chat.services.releaseFiles).toHaveBeenCalledWith([
        'pending-paste',
        'uploaded-paste',
        undefined,
      ]);
      expect(createPayload(chat.submission()!).payload).toMatchObject({
        text: draft.text,
        files: [expect.objectContaining({ file_id: 'uploaded-paste', filepath: '/paste.txt' })],
        quotes: [quote || 'draft-quote'],
        manualSkills: ['draft-skill'],
        reasoningOverride: reasoning,
      });
    },
  );

  it('sends a fitting pending paste inline without truncating it', () => {
    const paste = '🍊 "quoted"\\path\n```';
    const cancelUploads = jest.fn();
    const notifyPasteTooLarge = jest.fn();
    const chat = setup({
      files: new Map([['paste', { file_id: 'paste', progress: 0, size: 25, pastedText: paste }]]),
      services: createTurnServices({ cancelUploads, notifyPasteTooLarge }),
    });

    expect(chat.turns.ask({ text: '' })).toBeUndefined();
    expect(chat.submission()?.userMessage).toMatchObject({
      text: formatPastedText(paste),
      files: [],
    });
    expect(cancelUploads).toHaveBeenCalledWith(['paste']);
    expect(notifyPasteTooLarge).not.toHaveBeenCalled();
  });

  it('drains queued skills, quotes and reasoning into a fresh send', () => {
    // A saved OpenAI agent on a reasoning model, whose effort control accepts "high".
    const chat = setup({ agent: { provider: EModelEndpoint.openAI, model: 'gpt-5' } });
    const reasoningKey = getReasoningStateKey(conversationId, 0);
    chat.store.set(pendingManualSkillsByConvoId(conversationId), ['skill-b']);
    chat.store.set(pendingQuotesByConvoId(conversationId), ['quote-b']);
    chat.store.set(pendingReasoningOverrideFamily(reasoningKey), reasoning);

    chat.turns.ask({ text: 'Next' });

    expect(chat.submission()?.userMessage).toMatchObject({
      manualSkills: ['skill-b'],
      quotes: ['quote-b'],
      reasoningOverride: reasoning,
    });
    expect(chat.store.get(pendingManualSkillsByConvoId(conversationId))).toEqual([]);
    expect(chat.store.get(pendingQuotesByConvoId(conversationId))).toEqual([]);
    expect(chat.store.get(pendingReasoningOverrideFamily(reasoningKey))).toBeUndefined();
  });

  it('puts a drained reasoning choice back when the capabilities are not known yet', () => {
    // An OpenRouter-style custom endpoint whose per-model efforts were never fetched.
    const chat = setup({
      conversation: {
        ...agentsConversation,
        endpoint: EModelEndpoint.custom,
        model: 'openai/gpt-5',
      },
      services: createTurnServices({
        getEndpointsConfig: () => ({
          [EModelEndpoint.custom]: {
            type: EModelEndpoint.custom,
            userProvide: false,
            order: 0,
            customParams: { defaultParamsEndpoint: Providers.OPENROUTER },
          },
        }),
      }),
    });
    const reasoningKey = getReasoningStateKey(conversationId, 0);
    chat.store.set(pendingReasoningOverrideFamily(reasoningKey), reasoning);

    chat.turns.ask({ text: 'Next' });

    expect(chat.submission()?.userMessage.reasoningOverride).toBeUndefined();
    expect(chat.store.get(pendingReasoningOverrideFamily(reasoningKey))).toEqual(reasoning);
  });

  it('opens the new-chat route for a send that starts a chat', () => {
    const conversation = { ...agentsConversation, conversationId: Constants.NEW_CONVO as string };
    const chat = setup({
      conversation,
      messages: [],
      latestMessage: null,
      services: createTurnServices({ getRouteProjectId: () => 'a'.repeat(24) }),
    });

    chat.turns.ask({ text: 'Hello' });

    expect(chat.services.openNewChat).toHaveBeenCalledWith(`/c/new?projectId=${'a'.repeat(24)}`);
    expect(chat.submission()?.conversation.chatProjectId).toBe('a'.repeat(24));
  });

  it('records the submitted code decision on the pane conversation', () => {
    const chat = setup({
      services: createTurnServices({
        // The agent's metadata is unknown, so a workspace is required; the chat runs without one.
        readCodeInputs: () =>
          createTurnCodeInputs(
            {
              conversation: { ...agentsConversation, agent_id: 'agent_saved' },
              canRunCode: true,
              capabilities: ['execute_code', 'stateful_code_sessions'],
              startupConfig: { codeEnvironmentDecisionVersion: CODE_ENVIRONMENT_DECISION_VERSION },
            },
            { ...agentsConversation, codeEnvironmentMode: 'without_attached' },
          ),
      }),
    });

    chat.turns.ask({ text: 'Next' });

    expect(chat.conversation()?.codeEnvironmentMode).toBe('without_attached');
  });

  it('regenerates a response with the replayed user message and focuses it', () => {
    const chat = setup();
    chat.store.set(pendingManualSkillsByConvoId(conversationId), ['queued']);
    /** An older sibling is on screen: the regeneration must bring the new one into view. */
    chat.store.set(siblingIdxFamily(siblingKey('user-1')), 1);

    chat.turns.regenerate(response);

    expect(chat.submission()).toMatchObject({
      isRegenerate: true,
      userMessage: {
        text: 'Hello',
        overrideParentMessageId: 'user-1',
        manualSkills: ['skill-a'],
        quotes: ['quote-a'],
      },
    });
    expect(chat.written[0].map((message) => message.messageId)).toEqual(['user-1', 'response-1_']);
    expect(chat.store.get(siblingIdxFamily(siblingKey('user-1')))).toBe(0);
    expect(chat.store.get(pendingManualSkillsByConvoId(conversationId))).toEqual(['queued']);
  });

  describe('when no code workspace is available', () => {
    const codingAgent = {
      id: 'agent-1',
      name: 'Coder',
      provider: EModelEndpoint.openAI,
      model: 'gpt-5',
      stateful_code_sessions: true,
      tools: [Tools.execute_code],
      code_environment_id: 'vm-1',
    } as Agent;
    const attachedConvo: TConversation = {
      ...agentsConversation,
      codeEnvironmentMode: 'attached',
      codeWorkspaces: [{ environmentId: 'vm-1', workspaceId: 'repo-a' }],
    };
    const setupWorkspace = (
      status: CodeEnvironmentStatusSnapshot,
      extra?: { recoveryPending?: boolean; recoveryFailed?: boolean },
    ) => {
      const notify = jest.fn();
      const chat = setup({
        conversation: attachedConvo,
        services: createTurnServices({
          notifyCodeWorkspaceUnavailable: notify,
          readCodeInputs: () =>
            createTurnCodeInputs(
              {
                conversation: attachedConvo,
                primaryAgent: codingAgent,
                agentsMap: { 'agent-1': codingAgent },
                statefulCodeSessions: {
                  allowedEnvironments: ['user'],
                  environments: [{ id: 'vm-1', name: 'Workstation', type: 'attached' }],
                },
                startupConfig: {
                  codeEnvironmentDecisionVersion: CODE_ENVIRONMENT_DECISION_VERSION,
                },
                canRunCode: true,
                capabilities: ['execute_code', 'stateful_code_sessions'],
                configurationLoaded: true,
                statuses: { 'vm-1': status },
                ...extra,
              },
              attachedConvo,
            ),
        }),
      });
      return { chat, notify };
    };

    it('notifies and keeps the prior answer when regenerate is blocked', () => {
      const { chat, notify } = setupWorkspace({
        data: { environmentId: 'vm-1', status: 'offline' },
        isLoading: false,
        isError: false,
      });
      chat.store.set(siblingIdxFamily(siblingKey('user-1')), 1);

      expect(chat.turns.regenerate(response)).toBe(false);
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenCalledWith('unavailable');
      expect(chat.submission()).toBeNull();
      expect(chat.written).toEqual([]);
      expect(chat.store.get(siblingIdxFamily(siblingKey('user-1')))).toBe(1);
    });

    it('notifies on edit and resend and stays quiet for queued sends', () => {
      const { chat, notify } = setupWorkspace({
        isLoading: false,
        isError: true,
        isFetched: true,
      });

      expect(
        chat.turns.ask(
          { text: 'Edited prompt', parentMessageId: user.parentMessageId, conversationId },
          { editOf: user.messageId, overrideFiles: [], overrideQuotes: [] },
        ),
      ).toBe(false);
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenCalledWith('unavailable');

      const origin = { item: { id: 'queued-1', text: 'Follow up', createdAt: 1 } };
      expect(chat.turns.ask({ text: 'Follow up' }, { overrideQueuedMessageOrigin: origin })).toBe(
        false,
      );
      expect(notify).toHaveBeenCalledTimes(1);
      expect(chat.written).toEqual([]);
    });

    it('keeps a starter text when the workspace is still loading', () => {
      const { chat, notify } = setupWorkspace({ isLoading: true, isError: false });
      const reset = jest.fn();
      const route = {
        answerMode: { active: false, submitText: jest.fn() },
        steering: { duringRunActive: false, submitDuringRun: jest.fn() },
        submitMessage: (message: { text: string }) => {
          const sent = chat.turns.ask(message);
          if (sent !== false) reset();
          return sent;
        },
        reset,
      };

      expect(submitFromComposer(route, { text: 'Starter text' })).toBe(false);
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenCalledWith('loading');
      expect(reset).not.toHaveBeenCalled();
      expect(chat.submission()).toBeNull();

      const failed = setupWorkspace(
        {
          data: { environmentId: 'vm-1', status: 'ready', workspaces: [{ id: 'repo-a' }] },
          isLoading: false,
          isError: false,
        },
        { recoveryPending: true, recoveryFailed: true },
      );
      expect(failed.chat.turns.ask({ text: 'Starter text' })).toBe(false);
      expect(failed.notify).toHaveBeenCalledWith('reconcile_failed');
    });

    it('shows nothing when the send goes through', () => {
      const { chat, notify } = setupWorkspace({
        data: { environmentId: 'vm-1', status: 'ready', workspaces: [{ id: 'repo-a' }] },
        isLoading: false,
        isError: false,
      });

      expect(chat.turns.ask({ text: 'Next' })).toBeUndefined();
      expect(chat.submission()?.userMessage.text).toBe('Next');
      expect(notify).not.toHaveBeenCalled();
    });
  });
});
