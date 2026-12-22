import { configSchema } from 'librechat-data-provider';
import { normalizeLoadedConfig } from './resolution';
import { AppService } from './service';

it('starts Azure OpenAI from old YAML without deriving a retired endpoint', async () => {
  const yaml = {
    version: '1.3.19',
    endpoints: {
      azureAssistants: { version: 1 },
      azureOpenAI: {
        assistants: true,
        groups: [
          {
            apiKey: 'test-key',
            instanceName: 'east',
            group: 'east',
            version: '2024-10-21',
            assistants: false,
            models: { 'gpt-4o': { deploymentName: 'gpt-4o', assistants: false } },
          },
        ],
      },
    },
    modelSpecs: {
      list: [
        { name: 'old', label: 'Old', preset: { endpoint: 'azureAssistants' } },
        { name: 'active', label: 'Active', preset: { endpoint: 'azureOpenAI', model: 'gpt-4o' } },
      ],
    },
  };
  const config = normalizeLoadedConfig(yaml, configSchema.strict().parse(yaml));
  const result = await AppService({ config });
  expect(config.endpoints).not.toHaveProperty('azureAssistants');
  expect(result.endpoints).not.toHaveProperty('azureAssistants');
  expect(result.endpoints?.azureOpenAI?.modelNames).toEqual(['gpt-4o']);
  expect(result.endpoints?.azureOpenAI).not.toHaveProperty('assistants');
  expect(result.endpoints?.azureOpenAI?.groupMap.east?.models['gpt-4o']).toEqual({
    deploymentName: 'gpt-4o',
  });
  expect(result.modelSpecs?.list?.map((spec) => spec.name)).toEqual(['active']);
});
