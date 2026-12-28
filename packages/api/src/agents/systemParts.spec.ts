import { Providers } from '@librechat/agents';
import type { ContextAgent } from './systemParts';
import {
  ContextPartKeys,
  contributeContext,
  assembleSystemPrompt,
  sdkCachesConversationBlock,
  normalizeAdditionalInstructions,
} from './systemParts';

describe('contributeContext', () => {
  it('assembles parts in canonical order, whatever order they arrive in', () => {
    const agent: ContextAgent = {};
    contributeContext(agent, ContextPartKeys.skills, 'Skills');
    contributeContext(agent, ContextPartKeys.memoryGuard, 'Guard');
    contributeContext(agent, ContextPartKeys.project, 'Project');
    contributeContext(agent, ContextPartKeys.artifacts, 'Artifacts');
    expect(agent.additional_instructions).toBe('Project\n\nGuard\n\nArtifacts\n\nSkills');
  });
});

describe('normalizeAdditionalInstructions', () => {
  it('trims the init block before the request parts only where upstream trimmed the tail', () => {
    /** Responses and OpenAI-compatible runs joined the untrimmed tail with the run context. */
    const responses: ContextAgent = {};
    contributeContext(responses, ContextPartKeys.temporal, 'Today\n');
    contributeContext(responses, ContextPartKeys.memory, 'Memory');
    expect(responses.additional_instructions).toBe('Today\n\n\nMemory');

    const chat: ContextAgent = {};
    contributeContext(chat, ContextPartKeys.temporal, 'Today\n');
    normalizeAdditionalInstructions(chat);
    contributeContext(chat, ContextPartKeys.memory, 'Memory');
    expect(chat.additional_instructions).toBe('Today\n\nMemory');
  });
});

describe('assembleSystemPrompt', () => {
  const stableContext = true;

  it('puts tool instructions before the agent instructions, the dated runtime context in the conversation block and the rest after the tail with stableContext', () => {
    expect(
      assembleSystemPrompt(
        {
          instructions: 'Base',
          additional_instructions: 'Artifacts',
          toolContextMap: { web_search: 'Search instructions', empty: '' },
          dynamicToolContextMap: { web_search: 'Started at', execute_code: 'Files' },
        },
        { stableContext },
      ),
    ).toEqual({
      instructions: 'Search instructions\nBase',
      conversation_instructions: 'Started at',
      additional_instructions: 'Artifacts\nFiles',
    });
  });

  it('moves only per-turn parts when asked, keeping the rest in the conversation block', () => {
    const agent: ContextAgent = {
      instructions: 'Base',
      dynamicToolContextMap: { web_search: 'Started at', queued_code_files: 'Queued' },
    };
    contributeContext(agent, ContextPartKeys.artifacts, 'Artifacts');
    contributeContext(agent, ContextPartKeys.agentFiles, 'Files');
    contributeContext(agent, ContextPartKeys.memory, 'Memory');
    contributeContext(agent, ContextPartKeys.rag, 'Retrieved\n');
    expect(assembleSystemPrompt(agent, { stableContext, conversationBlock: true })).toEqual({
      instructions: 'Base',
      conversation_instructions: 'Artifacts\n\nFiles\nStarted at',
      additional_instructions: 'Retrieved\n\n\nMemory\n\nQueued',
    });
    expect(assembleSystemPrompt(agent, { stableContext }).additional_instructions).toBe(
      'Artifacts\n\nRetrieved\n\n\nMemory\n\nFiles\nQueued',
    );
  });

  it('keeps agent files before retrieval without creating a conversation block for summaries', () => {
    const agent: ContextAgent = {};
    contributeContext(agent, ContextPartKeys.rag, 'Passage');
    contributeContext(agent, ContextPartKeys.agentFiles, 'Reference');
    expect(assembleSystemPrompt(agent, { stableContext, staticFirst: true })).toEqual({
      instructions: '',
      conversation_instructions: '',
      additional_instructions: 'Reference\n\nPassage',
    });
    expect(assembleSystemPrompt(agent, { stableContext }).additional_instructions).toBe(
      'Passage\n\nReference',
    );
  });

  it('passes an empty conversation block when there is no context', () => {
    expect(
      assembleSystemPrompt({ instructions: 'Base' }, { stableContext, conversationBlock: true }),
    ).toEqual({ instructions: 'Base', conversation_instructions: '', additional_instructions: '' });
  });
});

describe('sdkCachesConversationBlock', () => {
  it.each([Providers.ANTHROPIC, Providers.OPENROUTER, Providers.BEDROCK])(
    'is true for %s with promptCache enabled',
    (provider) => {
      expect(sdkCachesConversationBlock(provider, { promptCache: true })).toBe(true);
    },
  );

  it.each([Providers.OPENAI, Providers.GOOGLE, Providers.AZURE, 'custom'])(
    'is false for %s even with promptCache',
    (provider) => {
      expect(sdkCachesConversationBlock(provider, { promptCache: true })).toBe(false);
    },
  );
});
