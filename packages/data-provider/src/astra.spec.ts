import { paramSettings, agentParamSettings, applyModelAwareDefaults } from './parameterSettings';
import { EModelEndpoint, ReasoningEffort, ReasoningMode } from './schemas';
import { defaultModels, initialModelsConfig } from './config';
import { alwaysReasons, supportsProMode } from './families';

/**
 * https://developers.openai.com/api/docs/models/gpt-6.3-astra
 * https://developers.openai.com/api/docs/models/gpt-6.2-astra
 * https://developers.openai.com/api/docs/guides/latest-model/gpt-6.2-astra.md (unsupported parameters)
 * https://developers.openai.com/api/docs/guides/latest-model/gpt-6.3-astra.md (no Pro mode)
 */
const models = ['gpt-6.3-astra', 'gpt-6.2-astra'];
const efforts = [
  ReasoningEffort.unset,
  ReasoningEffort.low,
  ReasoningEffort.medium,
  ReasoningEffort.high,
  ReasoningEffort.xhigh,
  ReasoningEffort.max,
];

it('lists the newest Astra first on chat and Agents, but not on Azure', () => {
  for (const endpoint of [EModelEndpoint.openAI, EModelEndpoint.agents] as const) {
    expect(defaultModels[endpoint].slice(0, 3)).toEqual([...models, 'gpt-6-astra']);
  }
  for (const model of models) {
    expect(initialModelsConfig[EModelEndpoint.azureOpenAI]).not.toContain(model);
  }
});

it.each(models)('offers only the controls %s supports', (model) => {
  for (const endpoint of [EModelEndpoint.openAI, EModelEndpoint.azureOpenAI] as const) {
    for (const settings of [paramSettings[endpoint]!, agentParamSettings[endpoint]!]) {
      const routing = {
        [model]: { default: true, on: true, off: false, firstPartyEndpoint: true },
      };
      const result = applyModelAwareDefaults(settings, endpoint, model, routing);
      const find = (key: string) => result.find((setting) => setting.key === key);
      expect(find('reasoning_effort')?.options).toEqual(efforts);
      expect(find('temperature')).toBeUndefined();
      expect(find('top_p')).toBeUndefined();
      expect(find('max_tokens')?.range?.max).toBe(128000);
      expect(find('useResponsesApi')?.default).toBe(true);
      expect(find('reasoning_mode')?.options?.includes(ReasoningMode.pro)).toBe(
        model === 'gpt-6.2-astra',
      );
    }
  }
});

it.each(models)('keeps every control for %s behind a gateway', (model) => {
  const settings = paramSettings[EModelEndpoint.openAI]!;
  const routing = { [model]: { default: false, on: true, off: false, firstPartyEndpoint: false } };
  expect(applyModelAwareDefaults(settings, EModelEndpoint.openAI, model, routing)).toEqual(
    applyModelAwareDefaults(settings, EModelEndpoint.openAI, 'gpt-6-astra', routing),
  );
});

it('identifies releases that always reason, with their snapshots and variants', () => {
  for (const model of [...models, 'gpt-6.2-sol']) {
    expect(alwaysReasons(model)).toBe(true);
    expect(alwaysReasons(`${model}-2026-12-11`)).toBe(true);
    expect(alwaysReasons(`${model}-healthcare`)).toBe(true);
  }
  for (const model of [undefined, null, 'gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.3-astral']) {
    expect(alwaysReasons(model)).toBe(false);
  }
  expect(supportsProMode('gpt-6.3-astra-2026-12-11')).toBe(false);
  expect(supportsProMode('gpt-6.2-astra')).toBe(true);
});
