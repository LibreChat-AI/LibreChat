import { renderHook } from '@testing-library/react';
import type { Agent } from 'librechat-data-provider';
import { useSelectableAgents } from '../AgentList';

const agent = (id: string, runtime?: Agent['runtime']) => ({ id, name: id, runtime });
const mockAgents = {
  self: agent('self'),
  local: agent('local'),
  module: agent('module', 'other'),
  remote: agent('remote', 'a2a'),
};
jest.mock('~/Providers', () => ({ useAgentsMapContext: () => mockAgents }));

const select = (a2a?: boolean) =>
  renderHook(() => useSelectableAgents({ currentAgentId: 'self', a2a })).result.current;

test('offers a remote A2A agent only where it can take part, and no other runtime', () => {
  expect(select().options.map(({ value }) => value)).toEqual(['local']);
  expect(select(true).options.map(({ value }) => value)).toEqual(['local', 'remote']);
  expect(select().getAgent('module')).toBe(mockAgents.module);
});
