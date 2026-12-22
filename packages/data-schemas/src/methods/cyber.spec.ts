import { createTxMethods, cacheTokenValues, premiumCacheTokenValues } from './tx';
import { matchModelName, findMatchingPattern } from './test-helpers';

const { getMultiplier, getCacheMultiplier } = createTxMethods({} as typeof import('mongoose'), {
  matchModelName,
  findMatchingPattern,
});
const model = 'gpt-6-cyber';

it.each([272000, 272001])(
  'uses the published whole-request Cyber tier for %i input tokens',
  (inputTokenCount) => {
    const long = inputTokenCount > 272000;
    expect(getMultiplier({ model, tokenType: 'prompt', inputTokenCount })).toBe(long ? 40 : 20);
    expect(getMultiplier({ model, tokenType: 'completion', inputTokenCount })).toBe(
      long ? 150 : 100,
    );
    expect(getCacheMultiplier({ model, cacheType: 'read', inputTokenCount })).toBe(long ? 4 : 2);
    expect(getCacheMultiplier({ model, cacheType: 'write', inputTokenCount })).toBe(long ? 50 : 25);
    expect(getCacheMultiplier({ model, cacheType: 'write12h', inputTokenCount })).toBe(
      long ? 100 : 50,
    );
  },
);

/** https://developers.openai.com/api/docs/pricing#cyber-models */
it('records the published 30-minute and 12-hour writes for both tiers', () => {
  expect(cacheTokenValues[model]).toEqual({ write: 25, write12h: 50, read: 2 });
  expect(premiumCacheTokenValues[model]).toEqual({
    threshold: 272000,
    write: 50,
    write12h: 100,
    read: 4,
  });
  expect(getCacheMultiplier({ valueKey: model, cacheType: 'write', inputTokenCount: 300000 })).toBe(
    50,
  );
});

/** https://developers.openai.com/api/docs/models/gpt-6.2-cyber */
it.each([
  { inputTokenCount: 272000, rates: [40, 200], cache: [2, 50, 100] },
  { inputTokenCount: 272001, rates: [80, 300], cache: [4, 100, 200] },
])('prices GPT-6.2 Cyber apart from GPT-6 Cyber at $inputTokenCount tokens', (tier) => {
  const { inputTokenCount, rates, cache } = tier;
  const release = 'gpt-6.2-cyber';
  expect([
    getMultiplier({ model: release, tokenType: 'prompt', inputTokenCount }),
    getMultiplier({ model: release, tokenType: 'completion', inputTokenCount }),
  ]).toEqual(rates);
  expect([
    getCacheMultiplier({ model: release, cacheType: 'read', inputTokenCount }),
    getCacheMultiplier({ model: release, cacheType: 'write', inputTokenCount }),
    getCacheMultiplier({ model: release, cacheType: 'write12h', inputTokenCount }),
  ]).toEqual(cache);
});

it.each([model, 'gpt-6.2-cyber'])('does not invent a one-hour cache-write rate for %s', (name) => {
  expect(getCacheMultiplier({ model: name, cacheType: 'write1h' })).toBeNull();
});
