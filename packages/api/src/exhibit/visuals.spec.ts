import { AgentCapabilities, configSchema } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import { buildSharedLinkStartupPayload } from '~/shared-links/config';
import { customVisualsOf, lacksVisualsAddress } from './visuals';

const env = { DOMAIN_CLIENT: 'https://chat.example.com', CREDS_KEY: 'c3'.repeat(32) };
const configOf = (extra: object = {}, capabilities = [AgentCapabilities.custom_visuals]) =>
  ({
    endpoints: { agents: { capabilities } },
    exhibits: { origin: { url: 'https://artifacts.example.com' } },
    ...extra,
  }) as unknown as AppConfig;

describe('customVisualsOf', () => {
  it('gives the page and the usual limits', () => {
    expect(customVisualsOf(configOf(), env)).toEqual({
      url: 'https://artifacts.example.com/exhibit/visual',
      maxCharacters: 24_000,
      maxPerAnswer: 2,
      maxHeight: 800,
      silentMs: 3_000,
    });
    expect(lacksVisualsAddress(configOf(), env)).toBe(false);
  });

  it('takes the limits of the deployment', () => {
    const visuals = { custom: { maxPerAnswer: 1, maxHeight: 400 } };
    expect(customVisualsOf(configOf({ visuals }), env)).toMatchObject({
      maxPerAnswer: 1,
      maxHeight: 400,
      silentMs: 3_000,
    });
  });

  it('gives nothing without the capability, also when it is taken away for a role later', () => {
    const none = configOf({}, [AgentCapabilities.visuals]);
    expect(customVisualsOf(none, env)).toBeUndefined();
    expect(customVisualsOf(undefined, env)).toBeUndefined();
    expect(lacksVisualsAddress(none, env)).toBe(false);
  });

  it.each<[string, AppConfig, NodeJS.ProcessEnv]>([
    ['no address', configOf({ exhibits: {} }), env],
    [
      'the address of the chat itself',
      configOf({ exhibits: { origin: { url: 'https://chat.example.com' } } }),
      env,
    ],
    ['no key of its own', configOf(), { ...env, CREDS_KEY: undefined }],
  ])('gives nothing with %s, which the start of the server warns about', (_, config, own) => {
    expect(customVisualsOf(config, own)).toBeUndefined();
    expect(lacksVisualsAddress(config, own)).toBe(true);
  });

  it('is told to a shared chat only where it is allowed', () => {
    expect(buildSharedLinkStartupPayload(configOf(), env).customVisuals?.url).toBe(
      'https://artifacts.example.com/exhibit/visual',
    );
    expect(buildSharedLinkStartupPayload(configOf({}, []), env)).not.toHaveProperty(
      'customVisuals',
    );
  });
});

describe('the settings', () => {
  const read = (custom: object) =>
    configSchema.safeParse({ version: '1.0.0', visuals: { custom } }).success;

  it('refuses limits that no browser could keep', () => {
    expect(read({ maxCharacters: 24_000, maxPerAnswer: 10, maxHeight: 2_000 })).toBe(true);
    expect(read({ maxCharacters: 24_001 })).toBe(false);
    expect(read({ maxPerAnswer: 11 })).toBe(false);
    expect(read({ silentMs: 10 })).toBe(false);
  });
});
