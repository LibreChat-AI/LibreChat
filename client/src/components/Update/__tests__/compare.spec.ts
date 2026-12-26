import { QueryClient } from '@tanstack/react-query';
import { QueryKeys, dataService } from 'librechat-data-provider';
import type { TStartupConfig } from 'librechat-data-provider';
import { startupConfigKey } from '~/data-provider';
import { compareSettings } from '../compare';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      peekStartupConfig: jest.fn(),
      getAIEndpoints: jest.fn(),
      getModels: jest.fn(),
    },
  };
});

const config = { appTitle: 'LibreChat', serverDomain: 'https://example.com' } as TStartupConfig;
const endpoints = { openAI: { order: 0, type: undefined } };

describe('compareSettings', () => {
  const client = new QueryClient();
  const readConfig = jest.mocked(dataService.peekStartupConfig);
  const readEndpoints = jest.mocked(dataService.getAIEndpoints);
  const readModels = jest.mocked(dataService.getModels);

  beforeEach(() => {
    jest.clearAllMocks();
    client.clear();
    client.setQueryData(startupConfigKey(true), config);
    client.setQueryData([QueryKeys.endpoints], endpoints);
    client.setQueryData([QueryKeys.models, 'openAI'], { openAI: ['a', 'b'] });
    readConfig.mockResolvedValue({ config: { ...config }, settings: 'new' });
    readEndpoints.mockResolvedValue({ ...endpoints });
    readModels.mockResolvedValue({ openAI: ['a', 'b'], google: ['c'] });
  });

  it('finds no difference in equal settings', async () => {
    expect(await compareSettings(client)).toEqual({ settings: 'new', differs: false });
  });

  it('ignores what a server-only update changes', async () => {
    readConfig.mockResolvedValue({
      config: { ...config, buildInfo: { commit: 'abc' }, showBirthdayIcon: true },
      settings: 'new',
    });
    expect(await compareSettings(client)).toEqual({ settings: 'new', differs: false });
  });

  it('stops at the first difference', async () => {
    readConfig.mockResolvedValue({
      config: { ...config, sharedLinksEnabled: true },
      settings: 'new',
    });
    expect(await compareSettings(client)).toEqual({ settings: 'new', differs: true });
    expect(readEndpoints).not.toHaveBeenCalled();
    expect(readModels).not.toHaveBeenCalled();
  });

  it('finds a new endpoint and a new model', async () => {
    readEndpoints.mockResolvedValue({ ...endpoints, google: { order: 1 } });
    expect(await compareSettings(client)).toEqual({ settings: 'new', differs: true });
    readEndpoints.mockResolvedValue({ ...endpoints });
    readModels.mockResolvedValue({ openAI: ['a', 'b', 'new'] });
    expect(await compareSettings(client)).toEqual({ settings: 'new', differs: true });
  });

  it('asks nothing it did not load', async () => {
    client.removeQueries([QueryKeys.models]);
    expect(await compareSettings(client)).toEqual({ settings: 'new', differs: false });
    expect(readModels).not.toHaveBeenCalled();
    client.clear();
    expect(await compareSettings(client)).toBeNull();
    expect(readConfig).toHaveBeenCalledTimes(1);
  });

  it('leaves the loaded settings in use', async () => {
    readConfig.mockResolvedValue({ config: { ...config, appTitle: 'New' }, settings: 'new' });
    await compareSettings(client);
    expect(client.getQueryData(startupConfigKey(true))).toBe(config);
  });
});
