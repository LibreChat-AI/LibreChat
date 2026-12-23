import { renderHook } from '@testing-library/react';
import { useSelectableAgents } from '../AgentList';

const agent = (id: string, remote?: boolean) => ({ id, name: id, remote });
const mockAgents = {
  self: agent('self'),
  local: agent('local'),
  remote: agent('remote', true),
};
jest.mock('~/Providers', () => ({ useAgentsMapContext: () => mockAgents }));

const select = (localOnly?: boolean) =>
  renderHook(() => useSelectableAgents({ currentAgentId: 'self', localOnly })).result.current;

test('offers an agent that runs elsewhere only where it can take part', () => {
  expect(select().options.map(({ value }) => value)).toEqual(['local', 'remote']);
  expect(select(true).options.map(({ value }) => value)).toEqual(['local']);
  expect(select(true).getAgent('remote')).toBe(mockAgents.remote);
});
