import type { TToolApprovalPolicy } from 'librechat-data-provider';
import { hasProviderWebSearch, removeDeniedProviderTools } from './search';
import { getOpenAIConfig } from '~/endpoints/openai/config';
import { getGoogleConfig } from '~/endpoints/google/llm';
import { getLLMConfig } from '~/endpoints/anthropic/llm';

type Built = { tools?: unknown[]; llmConfig: object };

const policy = (rules: TToolApprovalPolicy): TToolApprovalPolicy => ({ enabled: true, ...rules });
const denied = policy({ mode: 'bypass', deny: ['web_search'] });
const openRouter = 'https://openrouter.ai/api/v1';

/** Every way to switch on the search of a provider, built as a request builds it. */
const ways: Array<[string, () => Built]> = [
  [
    'a model parameter',
    () => getOpenAIConfig('key', { modelOptions: { model: 'gpt-5', web_search: true } }),
  ],
  [
    'addParams of an endpoint',
    () =>
      getOpenAIConfig('key', {
        modelOptions: { model: 'gpt-5', web_search: false },
        addParams: { web_search: true },
      }),
  ],
  [
    'xAI',
    () =>
      getOpenAIConfig(
        'key',
        {
          reverseProxyUrl: 'https://api.x.ai/v1',
          modelOptions: { model: 'grok-4', web_search: true },
        },
        'xai',
      ),
  ],
  [
    'OpenRouter',
    () =>
      getOpenAIConfig('key', {
        reverseProxyUrl: openRouter,
        modelOptions: { model: 'openai/gpt-5', web_search: true },
      }),
  ],
  [
    "OpenRouter's plugin in addParams",
    () =>
      getOpenAIConfig('key', {
        reverseProxyUrl: openRouter,
        modelOptions: { model: 'openai/gpt-5' },
        addParams: { plugins: [{ id: 'web' }] },
      }),
  ],
  [
    'Anthropic',
    () => getLLMConfig('key', { modelOptions: { model: 'claude-sonnet-4-5', web_search: true } }),
  ],
  [
    'Google',
    () =>
      getGoogleConfig('key', { modelOptions: { model: 'gemini-2.5-pro', web_search: true } }, true),
  ],
];

const searches = ({ tools, llmConfig }: Built) => hasProviderWebSearch(tools, { ...llmConfig });

describe('removeDeniedProviderTools', () => {
  it.each(ways)('takes out the search that %s switched on', (_way, build) => {
    const built = build();
    expect(searches(built)).toBe(true);
    expect(removeDeniedProviderTools(denied, built)).toBe(1);
    expect(searches(built)).toBe(false);
  });

  it.each([
    ['no policy', undefined],
    ['a policy that is switched off', { enabled: false, deny: ['web_search'] }],
    ['a rule that asks', policy({ mode: 'bypass', ask: ['web_search'] })],
    ['a mode that asks about every tool', policy({ mode: 'default' })],
    ['a rule for another tool', policy({ mode: 'bypass', deny: ['url_context'] })],
  ])('leaves it with %s', (_name, rules) => {
    for (const [, build] of ways) {
      const built = build();
      const before = structuredClone({ tools: built.tools, plugins: searches(built) });
      expect(removeDeniedProviderTools(rules, built)).toBe(0);
      expect({ tools: built.tools, plugins: searches(built) }).toEqual(before);
    }
  });

  it('takes it out where a mode refuses every tool that is not listed', () => {
    for (const [, build] of ways) {
      const built = build();
      expect(removeDeniedProviderTools(policy({ mode: 'dontAsk' }), built)).toBe(1);
      const listed = build();
      const rules = policy({ mode: 'dontAsk', allow: ['web_search'] });
      expect(removeDeniedProviderTools(rules, listed)).toBe(0);
    }
  });

  it('keeps the other plugins of OpenRouter', () => {
    const llmConfig = { modelKwargs: { plugins: [{ id: 'web' }, { id: 'file-parser' }] } };
    expect(removeDeniedProviderTools(denied, { llmConfig })).toBe(1);
    expect(llmConfig.modelKwargs.plugins).toEqual([{ id: 'file-parser' }]);
  });

  it("knows Google's reader for addresses by its own name", () => {
    const build = () =>
      getGoogleConfig(
        'key',
        { modelOptions: { model: 'gemini-2.5-pro', web_search: true, url_context: true } },
        true,
      );
    const built: Built = build();
    expect(built.tools).toHaveLength(2);
    removeDeniedProviderTools(policy({ mode: 'bypass', deny: ['url_context'] }), built);
    expect(built.tools).toEqual([{ googleSearch: {} }]);
    const other: Built = build();
    removeDeniedProviderTools(denied, other);
    expect(other.tools).toEqual([{ urlContext: {} }]);
  });
});
