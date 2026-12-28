import { renderHook } from '@testing-library/react';
import type { Agent, TChatProject, TConversation } from 'librechat-data-provider';
import useProjectNotice from './useProjectNotice';

let agents: Record<string, Partial<Agent>> = {};
let projects: Record<string, Partial<TChatProject>> = {};

jest.mock('~/data-provider', () => ({
  useGetAgentByIdQuery: (id?: string | null) => ({ data: agents[id ?? ''] }),
  useProjectQuery: (id?: string | null) => ({ data: projects[id ?? ''] }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values: { agent: string }) => `${key}:${values.agent}`,
}));

const chat = (name: string, chatProjectId: string | null = 'project') =>
  ({ endpoint: 'agents', agent_id: `agent_${name}`, chatProjectId }) as TConversation;
const line = (name: string) => `com_ui_project_instructions_unused:${name}`;

beforeEach(() => {
  agents = {
    agent_open: { id: 'agent_open', name: 'Open' },
    agent_closed: { id: 'agent_closed', name: 'Closed', allow_caller_instructions: false },
    agent_other: { id: 'agent_other', name: 'Other', allow_caller_instructions: false },
  };
  projects = {
    project: { _id: 'project', instructions: 'Use metric units.' },
    empty: { _id: 'empty', instructions: ' ' },
  };
});

describe('useProjectNotice', () => {
  it.each([
    ['an agent that takes them', chat('open'), []],
    ['an agent that does not', chat('closed'), [line('Closed')]],
    ['a chat outside any project', chat('closed', null), []],
    ['a project without instructions', chat('closed', 'empty'), []],
    ['an agent that has not loaded', chat('unknown'), []],
    ['a project that has not loaded', chat('closed', 'unknown'), []],
    ['a plain model', { ...chat('closed'), endpoint: 'openAI' } as TConversation, []],
    ['no chat', null, []],
  ])('says what holds for %s', (_case, conversation, expected) => {
    const { result } = renderHook(() => useProjectNotice(conversation));
    expect(result.current).toEqual(expected);
  });

  it('follows a chat that moves, and an agent that changes', () => {
    const { result, rerender } = renderHook(({ conversation }) => useProjectNotice(conversation), {
      initialProps: { conversation: chat('closed', null) },
    });
    expect(result.current).toEqual([]);
    rerender({ conversation: chat('closed') });
    expect(result.current).toEqual([line('Closed')]);
    rerender({ conversation: chat('open') });
    expect(result.current).toEqual([]);
  });

  it('names each of two agents side by side that does not use them', () => {
    const lines = (first: string, second: string) =>
      renderHook(() => useProjectNotice(chat(first), chat(second))).result.current;
    expect(lines('open', 'closed')).toEqual([line('Closed')]);
    expect(lines('closed', 'other')).toEqual([line('Closed'), line('Other')]);
    expect(lines('closed', 'closed')).toEqual([line('Closed')]);
  });
});
