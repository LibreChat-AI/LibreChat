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
      peekEndpoints: jest.fn(),
      peekModels: jest.fn(),
    },
  };
});

const config = { appTitle: 'LibreChat', serverDomain: 'https://example.com' } as TStartupConfig;
const endpoints = { openAI: { order: 0, type: undefined } };

describe('compareSettings', () => {
  const client = new QueryClient();
  const readConfig = jest.mocked(dataService.peekStartupConfig);
  const readEndpoints = jest.mocked(dataService.peekEndpoints);
  const readModels = jest.mocked(dataService.peekModels);

  beforeEach(() => {
    jest.clearAllMocks();
    client.clear();
    client.setQueryData(startupConfigKey(true), config);
    client.setQueryData([QueryKeys.endpoints], endpoints);
    client.setQueryData([QueryKeys.models, 'openAI'], { openAI: ['a', 'b'] });
    readConfig.mockResolvedValue({ data: { ...config }, settings: 'new' });
    readEndpoints.mockResolvedValue({ data: { ...endpoints }, settings: 'new' });
    readModels.mockResolvedValue({
      data: { openAI: ['a', 'b'], google: ['c'] },
      settings: 'new',
    });
  });

  it('finds no difference in equal settings', async () => {
    expect(await compareSettings(client)).toEqual({ settings: 'new', differs: false });
  });

  it('ignores what a server-only update changes', async () => {
    readConfig.mockResolvedValue({
      data: { ...config, buildInfo: { commit: 'abc' }, showBirthdayIcon: true },
      settings: 'new',
    });
    expect(await compareSettings(client)).toEqual({ settings: 'new', differs: false });
  });

  it('stops at the first difference', async () => {
    readConfig.mockResolvedValue({
      data: { ...config, sharedLinksEnabled: true },
      settings: 'new',
    });
    expect(await compareSettings(client)).toEqual({ settings: 'new', differs: true });
    expect(readEndpoints).not.toHaveBeenCalled();
    expect(readModels).not.toHaveBeenCalled();
  });

  it('finds a new endpoint and a new model', async () => {
    readEndpoints.mockResolvedValue({
      data: { ...endpoints, google: { order: 1 } },
      settings: 'new',
    });
    expect(await compareSettings(client)).toEqual({ settings: 'new', differs: true });
    readEndpoints.mockResolvedValue({ data: { ...endpoints }, settings: 'new' });
    readModels.mockResolvedValue({ data: { openAI: ['a', 'b', 'new'] }, settings: 'new' });
    expect(await compareSettings(client)).toEqual({ settings: 'new', differs: true });
  });

  it('draws no conclusion from replies made from different settings', async () => {
    readEndpoints.mockResolvedValue({
      data: { ...endpoints, google: { order: 1 } },
      settings: 'newer',
    });
    expect(await compareSettings(client)).toBeNull();
    readEndpoints.mockResolvedValue({ data: { ...endpoints }, settings: 'new' });
    readModels.mockResolvedValue({ data: { openAI: ['a', 'b'] }, settings: 'old' });
    expect(await compareSettings(client)).toBeNull();
    readModels.mockResolvedValue({ data: { openAI: ['a', 'b'] } });
    expect(await compareSettings(client)).toBeNull();
  });

  it('compares with what the tab has when the reply arrives', async () => {
    readConfig.mockImplementation(async () => {
      client.setQueryData(startupConfigKey(true), { ...config, appTitle: 'New' });
      return { data: { ...config, appTitle: 'New' }, settings: 'new' };
    });
    expect(await compareSettings(client)).toEqual({ settings: 'new', differs: false });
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
    readConfig.mockResolvedValue({ data: { ...config, appTitle: 'New' }, settings: 'new' });
    await compareSettings(client);
    expect(client.getQueryData(startupConfigKey(true))).toBe(config);
  });
});
