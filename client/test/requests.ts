import axios, { AxiosHeaders } from 'axios';
import { request } from 'librechat-data-provider';
import type { TStartupConfig } from 'librechat-data-provider';

/** The startup config a composer under test is given. */
export const startupConfig = {
  interface: { contextUsage: true },
  modelSpecs: { list: [] },
};

/**
 * Keeps every test of the calling file off the network: the startup config is answered and any
 * other request fails at once. A real request can fail after the file has finished, and the error
 * it then logs makes Jest exit nonzero with every test passing.
 */
export function stubRequests(config = startupConfig): void {
  const original = axios.defaults.adapter;
  beforeEach(() => {
    axios.defaults.adapter = async (request) => {
      if (request.url === '/api/config') {
        return { data: config, status: 200, statusText: 'OK', headers: {}, config: request };
      }
      throw new Error('Composer fixture blocks external API requests');
    };
  });
  afterEach(() => {
    axios.defaults.adapter = original;
  });
}

type StartupReply = Partial<Omit<TStartupConfig, 'projects'>> & {
  projects?: Partial<TStartupConfig['projects']>;
};

/** Answers the startup config, which is read with `request.getResponse` and not `request.get`. */
export function stubStartupConfig(data: StartupReply): jest.SpyInstance {
  return jest.spyOn(request, 'getResponse').mockResolvedValue({
    data,
    status: 200,
    statusText: 'OK',
    headers: {},
    config: { headers: new AxiosHeaders() },
  });
}
