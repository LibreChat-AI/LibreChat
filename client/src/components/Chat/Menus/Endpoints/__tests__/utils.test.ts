import type { Agent, TModelSpec } from 'librechat-data-provider';
import type { useLocalize } from '~/hooks';
import type { Endpoint } from '~/common';
import {
  filterItems,
  filterModels,
  getModelName,
  getDisplayValue,
  modelSearchNames,
  filterSelectorAgents,
} from '../utils';

const agentsEndpoint: Endpoint = {
  value: 'agents',
  label: 'My Agents',
  hasModels: true,
  icon: null,
  showMarketplace: true,
  searchAliases: ['agent marketplace', 'marketplace'],
};

const disabledAgentsEndpoint: Endpoint = {
  value: 'agents',
  label: 'My Agents',
  hasModels: false,
  icon: null,
};

describe('model selector utilities', () => {
  it('matches endpoint search aliases', () => {
    const results = filterItems([agentsEndpoint], 'marketplace', undefined, undefined);
    expect(results).toEqual([agentsEndpoint]);
  });

  it('matches localized Marketplace labels', () => {
    const localize = ((key: string) => {
      if (key === 'com_agents_marketplace') {
        return 'Tienda de Agentes';
      }
      if (key === 'com_ui_marketplace') {
        return 'Tienda';
      }
      return key;
    }) as ReturnType<typeof useLocalize>;

    const results = filterItems([agentsEndpoint], 'tienda', undefined, localize);
    expect(results).toEqual([agentsEndpoint]);
  });

  it('does not match agents when there are no selectable agent options', () => {
    const results = filterItems([disabledAgentsEndpoint], 'my agents', undefined, undefined);
    expect(results).toEqual([]);
  });

  it('matches localized model spec labels in any language without cross-locale false positives', () => {
    const localizedSpec = {
      name: 'smart-assistant',
      label: { en: 'Smart Assistant', de: 'Intelligenter Assistent' },
      preset: { endpoint: 'openAI', model: 'gpt-4o' },
    } as TModelSpec;

    expect(filterItems([localizedSpec], 'intelligenter', undefined, undefined)).toEqual([
      localizedSpec,
    ]);
    expect(filterItems([localizedSpec], 'smart', undefined, undefined)).toEqual([localizedSpec]);
    expect(filterItems([localizedSpec], 'assistant intelligenter', undefined, undefined)).toEqual(
      [],
    );
  });

  it('resolves localized model spec labels in getDisplayValue', () => {
    const localize = ((key: string) => key) as ReturnType<typeof useLocalize>;
    const localizedSpec = {
      name: 'smart-assistant',
      label: { en: 'Smart Assistant', de: 'Intelligenter Assistent' },
      preset: { endpoint: 'openAI', model: 'gpt-4o' },
    } as TModelSpec;

    expect(
      getDisplayValue({
        localize,
        lang: 'de-DE',
        mappedEndpoints: [],
        modelSpecs: [localizedSpec],
        selectedValues: { endpoint: 'openAI', model: 'gpt-4o', modelSpec: 'smart-assistant' },
      }),
    ).toBe('Intelligenter Assistent');

    expect(
      getDisplayValue({
        localize,
        mappedEndpoints: [],
        modelSpecs: [localizedSpec],
        selectedValues: { endpoint: 'openAI', model: 'gpt-4o', modelSpec: 'smart-assistant' },
      }),
    ).toBe('Smart Assistant');
  });
});

describe('filterSelectorAgents', () => {
  const own = { id: 'agent_own', name: 'Own', isEditable: true } as Agent;
  const pinnedShared = { id: 'agent_pinned', name: 'Pinned', isEditable: false } as Agent;
  const otherShared = { id: 'agent_other', name: 'Other', isEditable: false } as Agent;
  const list = [own, pinnedShared, otherShared];

  it('keeps pinned agents the user cannot edit when only editable agents are listed', () => {
    const result = filterSelectorAgents(list, {
      editableOnly: true,
      pinnedAgentIds: new Set(['agent_pinned']),
    });
    expect(result).toEqual([own, pinnedShared]);
  });

  it('drops agents the user cannot edit and has not pinned when only editable agents are listed', () => {
    const result = filterSelectorAgents(list, { editableOnly: true, pinnedAgentIds: new Set() });
    expect(result).toEqual([own]);
  });

  it('returns every agent when the list is not limited to editable agents', () => {
    const result = filterSelectorAgents(list, { editableOnly: false, pinnedAgentIds: new Set() });
    expect(result).toEqual(list);
  });

  it('passes an undefined list through', () => {
    const result = filterSelectorAgents(undefined, {
      editableOnly: true,
      pinnedAgentIds: new Set(['agent_pinned']),
    });
    expect(result).toBeUndefined();
  });

  it('ignores pinned ids absent from the viewable list (deleted or no longer shared)', () => {
    const result = filterSelectorAgents(list, {
      editableOnly: true,
      pinnedAgentIds: new Set(['agent_deleted', 'agent_unshared']),
    });
    expect(result).toEqual([own]);
  });

  it('keeps agents whose isEditable flag is undefined when only editable agents are listed', () => {
    const legacy = { id: 'agent_legacy', name: 'Legacy' } as Agent;
    const result = filterSelectorAgents([legacy, otherShared], {
      editableOnly: true,
      pinnedAgentIds: new Set(),
    });
    expect(result).toEqual([legacy]);
  });
});

const claudeEndpoint: Endpoint = {
  value: 'Claude',
  label: 'Claude',
  hasModels: true,
  icon: null,
  models: [{ name: 'claude-opus-4-8' }, { name: 'claude-sonnet-4-6' }],
  modelLabels: { 'claude-opus-4-8': 'Opus 4.8' },
};

describe('getModelName', () => {
  it('returns the declared label for a labelled model', () => {
    expect(getModelName(claudeEndpoint, 'claude-opus-4-8')).toBe('Opus 4.8');
  });

  it('returns undefined for a model with no label, so callers fall back to the id', () => {
    expect(getModelName(claudeEndpoint, 'claude-sonnet-4-6')).toBeUndefined();
  });

  it('ignores modelLabels on the agents endpoint', () => {
    const agents: Endpoint = {
      value: 'agents',
      label: 'Agents',
      hasModels: true,
      icon: null,
      agentNames: { 'agent-1': 'Support Agent', 'agent-2': '' },
      modelLabels: { 'agent-1': 'Never Rendered' },
    };
    expect(getModelName(agents, 'agent-1')).toBe('Support Agent');
    /* An unnamed agent stores '', which must read as no name at all. */
    expect(getModelName(agents, 'agent-2')).toBeUndefined();
  });

  it('tolerates a missing endpoint or model', () => {
    expect(getModelName(null, 'claude-opus-4-8')).toBeUndefined();
    expect(getModelName(claudeEndpoint, null)).toBeUndefined();
  });
});

describe('label-aware search', () => {
  it('matches an endpoint on a model label', () => {
    expect(filterItems([claudeEndpoint], 'opus 4.8', undefined, undefined)).toEqual([
      claudeEndpoint,
    ]);
  });

  it('still matches an endpoint on the raw model id', () => {
    expect(filterItems([claudeEndpoint], 'claude-opus', undefined, undefined)).toEqual([
      claudeEndpoint,
    ]);
  });

  it('filters models by label and by id, since a label is additive', () => {
    const models = ['claude-opus-4-8', 'claude-sonnet-4-6'];
    expect(filterModels(claudeEndpoint, models, 'Opus 4.8', undefined)).toEqual([
      'claude-opus-4-8',
    ]);
    expect(filterModels(claudeEndpoint, models, 'opus-4-8', undefined)).toEqual([
      'claude-opus-4-8',
    ]);
  });

  it('ignores modelLabels on agents endpoints when searching', () => {
    const agentsWithLabels: Endpoint = {
      ...agentsEndpoint,
      models: [{ name: 'agent-1' }],
      agentNames: { 'agent-1': 'Support Agent' },
      modelLabels: { 'agent-1': 'Secret Label' },
    };
    expect(modelSearchNames(agentsWithLabels, 'agent-1')).toEqual(['Support Agent']);
    expect(filterItems([agentsWithLabels], 'secret label', undefined, undefined)).toEqual([]);
    expect(filterModels(agentsWithLabels, ['agent-1'], 'secret label', undefined)).toEqual([]);
  });
});

describe('getDisplayValue', () => {
  const localize = ((key: string) => key) as ReturnType<typeof useLocalize>;

  it('shows the label of the selected model', () => {
    expect(
      getDisplayValue({
        localize,
        mappedEndpoints: [claudeEndpoint],
        selectedValues: { endpoint: 'Claude', model: 'claude-opus-4-8', modelSpec: '' },
        modelSpecs: [],
      }),
    ).toBe('Opus 4.8');
  });

  it('falls back to the raw model id when no label is configured', () => {
    expect(
      getDisplayValue({
        localize,
        mappedEndpoints: [claudeEndpoint],
        selectedValues: { endpoint: 'Claude', model: 'claude-sonnet-4-6', modelSpec: '' },
        modelSpecs: [],
      }),
    ).toBe('claude-sonnet-4-6');
  });

  describe('for an agent the chat can no longer reach', () => {
    const show = (options: Partial<Parameters<typeof getDisplayValue>[0]>) =>
      getDisplayValue({
        localize,
        mappedEndpoints: [agentsEndpoint],
        selectedValues: { endpoint: 'agents', model: 'agent_1', modelSpec: '' },
        modelSpecs: [],
        ...options,
      });

    it.each([undefined, {}])(
      'says that it is unavailable when its name is unknown',
      (agentsMap) => {
        expect(show({ agentsMap, agentGone: true })).toBe('com_ui_agent_unavailable');
      },
    );

    it('says so to a person without any agent as well', () => {
      expect(show({ mappedEndpoints: [], agentGone: true })).toBe('com_ui_agent_unavailable');
      const selectedValues = { endpoint: 'openAI', model: 'gpt-4o', modelSpec: '' };
      expect(show({ mappedEndpoints: [], selectedValues, agentGone: true })).toBe(
        'com_ui_select_model',
      );
    });

    it('keeps a name that the person may still see', () => {
      const agentsMap = { agent_1: { id: 'agent_1', name: 'Accounts' } as Agent };
      expect(show({ agentsMap, agentGone: true })).toBe('Accounts');
      const named = { ...agentsEndpoint, agentNames: { agent_1: 'Accounts' } };
      expect(show({ mappedEndpoints: [named], agentGone: true })).toBe('Accounts');
    });

    it('does not call it unavailable unless the server said so', () => {
      expect(show({ agentsMap: {} })).toBe('agent_1');
    });
  });

  it('keeps model spec labels ahead of modelLabels', () => {
    expect(
      getDisplayValue({
        localize,
        mappedEndpoints: [claudeEndpoint],
        selectedValues: { endpoint: 'Claude', model: 'claude-opus-4-8', modelSpec: 'custom-spec' },
        modelSpecs: [
          {
            name: 'custom-spec',
            label: 'Custom Spec Label',
            preset: { endpoint: 'Claude', model: 'claude-opus-4-8' },
          },
        ],
      }),
    ).toBe('Custom Spec Label');
  });
});
