import { resolveLocalizedString } from 'librechat-data-provider';
import type { TModelSpec } from 'librechat-data-provider';
import type { useLocalize, useLocalizedConfig } from '~/hooks';
import type { Endpoint } from '~/common';
import { filterItems, getDisplayValue } from '../utils';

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

    const results = filterItems([agentsEndpoint], 'tienda', undefined, undefined, localize);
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
    const getLocalizedValue = ((value, fallback = '') =>
      resolveLocalizedString(value, 'de-DE', fallback)) as ReturnType<typeof useLocalizedConfig>;
    const localizedSpec = {
      name: 'smart-assistant',
      label: { en: 'Smart Assistant', de: 'Intelligenter Assistent' },
      preset: { endpoint: 'openAI', model: 'gpt-4o' },
    } as TModelSpec;

    expect(
      getDisplayValue({
        localize,
        getLocalizedValue,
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
