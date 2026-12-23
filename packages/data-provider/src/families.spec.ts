import { gpt6Tier, gpt6Release, gptVariantBase, gptPointReleaseFamily } from './families';

describe('gptPointReleaseFamily', () => {
  it.each([
    ['gpt-6.1-sol', 'gpt-6-sol'],
    ['GPT-6.1-Sol', 'GPT-6-Sol'],
    ['gpt-6.1-sol-2026-10-01', 'gpt-6-sol-2026-10-01'],
    ['gpt-6.2-astra', 'gpt-6-astra'],
    ['openai/gpt-6.1-luna', 'openai/gpt-6-luna'],
    ['us.openai.gpt-6.1-sol', 'us.openai.gpt-6-sol'],
    ['gpt-7.3-sol', 'gpt-7-sol'],
  ])('maps %s to its family %s', (model, family) => {
    expect(gptPointReleaseFamily(model)).toBe(family);
  });

  it.each([
    'gpt-6-sol',
    'gpt-5.6',
    'gpt-6.1',
    'chatgpt-4o-latest',
    'mygpt-6.1-sol',
    'claude-opus-5-5',
  ])('leaves %s alone', (model) => {
    expect(gptPointReleaseFamily(model)).toBeUndefined();
  });
});

describe('gptVariantBase', () => {
  it.each([
    ['gpt-daybreak-blue-6-sol', 'gpt-6-sol'],
    ['GPT-Daybreak-Blue-6-Luna', 'GPT-6-Luna'],
    ['gpt-daybreak-blue-5.6-sol', 'gpt-5.6-sol'],
    ['gpt-daybreak-blue-6-sol-2026-11-01', 'gpt-6-sol-2026-11-01'],
    ['openai/gpt-daybreak-blue-6-sol', 'openai/gpt-6-sol'],
    ['us.openai.gpt-daybreak-6.1-terra', 'us.openai.gpt-6.1-terra'],
  ])('maps %s to its base release %s', (model, base) => {
    expect(gptVariantBase(model)).toBe(base);
  });

  it.each([
    'gpt-6-sol',
    'gpt-6.1-sol',
    'gpt-4o-mini',
    'gpt-oss-120b',
    'gpt-image-1',
    'gpt-realtime-2025-08-28',
    'gpt-audio-mini-2025-10-06',
    'chatgpt-daybreak-6-sol',
    'claude-opus-5-5',
  ])('leaves %s alone', (model) => {
    expect(gptVariantBase(model)).toBeUndefined();
  });
});

describe('gpt6Tier', () => {
  it.each([
    ['gpt-6-sol', 'sol'],
    ['gpt-6.1-sol', 'sol'],
    ['GPT-6.1-SOL-2026-10-01', 'sol'],
    ['gpt-6-luna-2026-09-22', 'luna'],
    ['gpt-6.2-astra', 'astra'],
    ['gpt-6.1-terra', 'terra'],
    ['GPT-6.1-TERRA-2026-10-26', 'terra'],
  ])('reads the tier of %s', (model, tier) => {
    expect(gpt6Tier(model)).toBe(tier);
  });

  it.each([
    undefined,
    null,
    '',
    'gpt-6-solar',
    'gpt-60-sol',
    'gpt-5.6-luna',
    'gpt-5.6-terra',
    'gpt-6.1-terrarium',
    'openai/gpt-6-sol',
  ])('has no tier for %p', (model) => {
    expect(gpt6Tier(model)).toBeUndefined();
  });
});

describe('gpt6Release', () => {
  it.each([
    ['gpt-6.1-terra', 'gpt-6.1-terra'],
    ['gpt-6.1-terra-2026-10-26', 'gpt-6.1-terra'],
    ['GPT-6.1-TERRA-2026-10-26', 'GPT-6.1-TERRA'],
    ['gpt-6.1-sol-2026-10-01', 'gpt-6.1-sol'],
    ['gpt-6-astra-2026-09-03', 'gpt-6-astra'],
  ])('resolves %s to %s', (model, release) => {
    expect(gpt6Release(model)).toBe(release);
  });
  it.each([undefined, null, 'gpt-5.6-terra', 'gpt-6.1-terrarium', 'openai/gpt-6.1-terra'])(
    'ignores %p',
    (model) => expect(gpt6Release(model)).toBeUndefined(),
  );
});
