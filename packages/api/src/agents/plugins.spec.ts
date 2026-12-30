import { Types } from 'mongoose';
import { AgentCapabilities } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { AgentPlugins } from '~/plugins';
import { joinSkillScopes, withAgentPlugins } from './plugins';

const [own, added] = [new Types.ObjectId(), new Types.ObjectId()];
const plugins = [{ id: 'a-plugin', version: 1 }];
const author = new Types.ObjectId().toString();
const user = { id: 'reader', role: 'USER' };
const configWith = (capabilities: AgentCapabilities[]) =>
  ({ endpoints: { agents: { capabilities } } }) as Partial<AppConfig> as AppConfig;
const parts = { accessibleSkillIds: [own], pluginServers: ['mine'], skillStates: {} };

describe('the plugins of an agent in its run', () => {
  const addParts = jest.fn<
    ReturnType<AgentPlugins<Types.ObjectId>['addParts']>,
    Parameters<AgentPlugins<Types.ObjectId>['addParts']>
  >(async () => ({
    skillIds: [own, added],
    servers: ['mine', 'theirs'],
    added: [added.toString()],
  }));
  const appConfig = configWith([AgentCapabilities.skills]);
  const context = { user, appConfig, addParts };
  beforeEach(() => addParts.mockClear());

  it('come beside what the person has, by the access of the author', async () => {
    expect(await withAgentPlugins({ author, plugins }, parts, context)).toEqual({
      pluginServers: ['mine', 'theirs'],
      accessibleSkillIds: [own, added],
      skillStates: { [added.toString()]: true },
      source: { author, plugins },
    });
    expect(addParts).toHaveBeenCalledWith(
      { author, plugins },
      { userId: 'reader', role: 'USER', idOnTheSource: undefined },
      { skillIds: [own], servers: ['mine'], withSkills: true },
    );
  });

  it('leave a skill off that the person switched off', async () => {
    const off = { [added.toString()]: false };
    const found = await withAgentPlugins(
      { author, plugins },
      { ...parts, skillStates: off },
      context,
    );
    expect(found.skillStates).toEqual(off);
  });

  it('leave a skill off for a person who has no other skill', async () => {
    const off = { [added.toString()]: false };
    addParts.mockResolvedValueOnce({
      skillIds: [added],
      servers: [],
      added: [added.toString()],
      switches: off,
    });
    const found = await withAgentPlugins({ author, plugins }, { skillStates: {} }, context);
    expect(found.skillStates).toEqual(off);
  });

  it('bring no skills where the deployment has none', async () => {
    await withAgentPlugins({ author, plugins }, parts, { ...context, appConfig: configWith([]) });
    expect(addParts.mock.calls[0][2]).toMatchObject({ withSkills: false });
  });

  it.each([
    ['an agent without plugins', { author }, context],
    ['an empty list', { author, plugins: [] }, context],
    ['nobody who runs it', { author, plugins }, { ...context, user: undefined }],
  ])('ask nothing for %s', async (_name, agent, given) => {
    const found = await withAgentPlugins(agent, parts, given);
    expect(found).toEqual(parts);
    expect(found.accessibleSkillIds).toBe(parts.accessibleSkillIds);
    expect(addParts).not.toHaveBeenCalled();
  });
});

describe('the skills that the history of a chat may load', () => {
  it('are the ones of the person where no agent has a plugin', () => {
    const agents = [
      { accessibleSkillIds: [added], skillScope: { ids: [], selectedByAgent: true } },
    ];
    expect(joinSkillScopes([own], agents)).toEqual({ accessibleSkillIds: [own] });
  });

  it('include the ones of an agent with plugins, each once', () => {
    const skillScope = {
      selectedByAgent: false,
      ids: [own, added].map(String),
      plugins: { author, plugins },
    };
    expect(joinSkillScopes([own], [{ accessibleSkillIds: [own, added], skillScope }])).toEqual({
      accessibleSkillIds: [own, added],
      scopes: [skillScope],
    });
  });
});
