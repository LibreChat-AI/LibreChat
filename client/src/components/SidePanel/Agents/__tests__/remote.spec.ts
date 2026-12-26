import { EModelEndpoint } from 'librechat-data-provider';
import type { Agent, TEndpointsConfig } from 'librechat-data-provider';
import type { AgentForm } from '~/common';
import { composeRuntimePayload, getRemoteChoice, listRefused, showsLocalTools } from '../remote';

const travel = { id: 'travel', label: 'Travel desk' };
const endpointsConfig: TEndpointsConfig = {
  [EModelEndpoint.agents]: { order: 0, a2aAgents: [travel] },
};
const bind = (id: string) => ({ id, protocolVersion: 1 as const });
const stored = (id?: string, extra: Partial<Agent> = {}) =>
  ({ id: 'agent_1', sdk_runtime: id ? bind(id) : null, ...extra }) as AgentForm['agent'];
const saved = { provider: 'openAI', model: 'gpt-4o', tools: ['get_weather', 'file_search'] };

describe('getRemoteChoice', () => {
  it('tells a listed agent from one that is only stored', () => {
    expect(getRemoteChoice(endpointsConfig, bind('travel')).picked).toEqual(travel);
    expect(getRemoteChoice(endpointsConfig, bind('gone'))).toEqual({
      options: [travel],
      picked: undefined,
      unlisted: 'gone',
    });
  });

  it('has nothing to offer when no remote agent is listed', () => {
    expect(getRemoteChoice({}, null)).toEqual({ options: [] });
    expect(getRemoteChoice(undefined, undefined).options).toEqual([]);
  });
});

describe('composeRuntimePayload', () => {
  it('changes nothing for an agent that runs on a model', () => {
    expect(composeRuntimePayload({ agent: stored(), sdk_runtime: null }, {}, saved)).toEqual(saved);
  });

  it('binds a picked agent, clears what it cannot have and keeps the model', () => {
    const payload = composeRuntimePayload(
      { agent: stored(), sdk_runtime: bind('travel') },
      { picked: travel },
      saved,
    );
    expect(payload).toMatchObject({
      model: 'gpt-4o',
      provider: 'openAI',
      tools: [],
      edges: [],
      agent_ids: [],
      skills_enabled: false,
      sdk_runtime: bind('travel'),
      subagents: { enabled: false },
      stateful_code_sessions: false,
    });
    /** What stays saved is not sent, so it stays as it was. */
    expect(payload).not.toHaveProperty('instructions');
    expect(payload).not.toHaveProperty('model_parameters');
  });

  it('can be stored where no model was ever chosen', () => {
    const payload = composeRuntimePayload(
      { sdk_runtime: bind('travel') },
      { picked: travel },
      { provider: '', model: '', tools: [] },
    );
    expect(payload).toMatchObject({ provider: 'openAI', model: 'travel' });
  });

  it.each([
    ['is not in the editor’s list', {}],
    ['is removed from the server and the list is empty', getRemoteChoice({}, bind('travel'))],
  ])('clears nothing when the remote agent %s', (_name, choice) => {
    const form = { agent: stored('travel', { tools: saved.tools }), sdk_runtime: bind('travel') };
    expect(composeRuntimePayload(form, choice, saved)).toEqual(saved);
  });

  it('keeps an unlisted agent that never had a model as it is stored', () => {
    const form = {
      agent: stored('gone', { provider: 'custom', tools: [] }),
      sdk_runtime: bind('gone'),
    };
    const blank = { provider: '', model: '', tools: [] };
    expect(
      composeRuntimePayload(form, getRemoteChoice(endpointsConfig, bind('gone')), blank),
    ).toEqual({ provider: 'custom', model: 'gone', tools: [] });
  });

  it('adds no tools when saving an unlisted remote agent, while still letting a stored one be removed', () => {
    const unlisted = getRemoteChoice(endpointsConfig, bind('admin-only'));
    const clean = { agent: stored('admin-only', { tools: [] }), sdk_runtime: bind('admin-only') };
    expect(composeRuntimePayload(clean, unlisted, { ...saved, tools: ['web_search'] })).toEqual({
      provider: 'openAI',
      model: 'gpt-4o',
      tools: [],
    });

    const refused = {
      agent: stored('admin-only', { tools: ['web_search'] }),
      sdk_runtime: bind('admin-only'),
    };
    expect(composeRuntimePayload(refused, unlisted, { ...saved, tools: [] })).toEqual({
      provider: 'openAI',
      model: 'gpt-4o',
      tools: [],
    });
    expect(
      composeRuntimePayload(refused, unlisted, { ...saved, tools: ['web_search', 'file_search'] }),
    ).toEqual({
      provider: 'openAI',
      model: 'gpt-4o',
      tools: ['web_search'],
    });
  });

  it('switches an unlisted remote agent to a listed server or back to a local model', () => {
    const toListed = {
      agent: stored('admin-only', { tools: ['web_search'] }),
      sdk_runtime: bind('travel'),
    };
    expect(
      composeRuntimePayload(toListed, getRemoteChoice(endpointsConfig, bind('travel')), saved),
    ).toMatchObject({
      sdk_runtime: bind('travel'),
      tools: [],
    });

    const toLocal = { agent: stored('admin-only'), sdk_runtime: null };
    expect(composeRuntimePayload(toLocal, getRemoteChoice(endpointsConfig, null), saved)).toEqual({
      ...saved,
      sdk_runtime: null,
    });
  });

  it('clears nothing on a later save, and adds no tool for files that are still attached', () => {
    const form = {
      agent: stored('travel', { tools: ['get_weather'] }),
      sdk_runtime: bind('travel'),
    };
    expect(composeRuntimePayload(form, { picked: travel }, saved)).toEqual({
      ...saved,
      tools: ['get_weather'],
    });
  });

  it('removes the binding when a model is chosen again', () => {
    expect(
      composeRuntimePayload({ agent: stored('travel'), sdk_runtime: null }, {}, saved),
    ).toEqual({ ...saved, sdk_runtime: null });
  });
});

describe('showsLocalTools', () => {
  const choice = { options: [travel], picked: travel };

  it('hides them for a remote agent', () => {
    expect(showsLocalTools(choice, { agent: stored('travel'), sdk_runtime: bind('travel') })).toBe(
      false,
    );
    const switching = { agent: stored(undefined, { tools: ['x'] }), sdk_runtime: bind('travel') };
    expect(showsLocalTools(choice, switching)).toBe(false);
  });

  it('keeps them in sight while they stop a stored remote agent', () => {
    const agent = stored('travel', { tools: ['get_weather'] });
    expect(listRefused(agent)).toEqual(['com_ui_tools']);
    expect(showsLocalTools(choice, { agent, sdk_runtime: bind('travel') })).toBe(true);
  });

  it('hides them for an unlisted or removed remote agent unless a stored tool stops it', () => {
    const unlisted = getRemoteChoice(endpointsConfig, bind('admin-only'));
    const removed = getRemoteChoice({}, bind('gone'));

    expect(
      showsLocalTools(unlisted, { agent: stored('admin-only'), sdk_runtime: bind('admin-only') }),
    ).toBe(false);
    expect(showsLocalTools(removed, { agent: stored('gone'), sdk_runtime: bind('gone') })).toBe(
      false,
    );

    const refused = stored('admin-only', { tools: ['web_search'] });
    expect(showsLocalTools(unlisted, { agent: refused, sdk_runtime: bind('admin-only') })).toBe(
      true,
    );
    expect(
      showsLocalTools(getRemoteChoice(endpointsConfig, null), {
        agent: stored('admin-only'),
        sdk_runtime: null,
      }),
    ).toBe(true);
  });
});
