import { EModelEndpoint } from 'librechat-data-provider';
import type { TModelSpec } from 'librechat-data-provider';
import { getOfferedAgents, isAgentOffered } from './locks';

const spec = (name: string, preset: TModelSpec['preset'], extra?: Partial<TModelSpec>) => ({
  name,
  label: name,
  preset,
  ...extra,
});
const list: TModelSpec[] = [
  spec('named', { endpoint: EModelEndpoint.agents, agent_id: 'agent_named' }),
  spec(
    'hidden',
    { endpoint: EModelEndpoint.agents, agent_id: 'agent_hidden' },
    { showInMenu: false },
  ),
  spec('model', { endpoint: EModelEndpoint.openAI, agent_id: 'agent_elsewhere', model: 'gpt' }),
];
const enforced = { enforce: true, prioritize: true, list };
const offered = (modelSpecs: Parameters<typeof isAgentOffered>[0]) =>
  ['agent_named', 'agent_hidden', 'agent_elsewhere', 'agent_other'].filter((id) =>
    isAgentOffered(modelSpecs, id),
  );

describe('isAgentOffered', () => {
  it('offers the agents that an enforced agent spec names, hidden ones too', () => {
    expect(offered(enforced)).toEqual(['agent_named', 'agent_hidden']);
  });

  it.each([
    ['without specs', undefined],
    ['while specs are not enforced', { ...enforced, enforce: false }],
    ['while there is no spec to enforce', { ...enforced, list: [] }],
  ])('offers every agent %s', (_name, modelSpecs) => {
    expect(offered(modelSpecs)).toHaveLength(4);
  });
});

describe('getOfferedAgents', () => {
  const agents = [{ id: 'agent_other' }, null, { id: 'agent_named' }];

  it('keeps the agents that may be run by name', () => {
    expect(getOfferedAgents(enforced, agents)).toEqual([{ id: 'agent_named' }]);
    expect(getOfferedAgents(undefined, agents)).toEqual([agents[0], agents[2]]);
  });
});
