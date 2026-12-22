import { getProxyForUrl } from 'proxy-from-env';
import { createSSRFSafeAgents, createSSRFSafeNodeProxyAgent } from '~/auth/agent';
import { getActionTransport } from './transport';

jest.mock('proxy-from-env');
jest.mock('~/auth/agent');

const resolveProxy = jest.mocked(getProxyForUrl);
const createDirect = jest.mocked(createSSRFSafeAgents);
const createTunnel = jest.mocked(createSSRFSafeNodeProxyAgent);

describe('Action outbound transport', () => {
  it('uses the guarded tunnel without adding the proxy to the destination exemptions', () => {
    const tunnel = {} as ReturnType<typeof createSSRFSafeNodeProxyAgent>;
    resolveProxy.mockReturnValueOnce('http://proxy.internal:3128');
    createTunnel.mockReturnValueOnce(tunnel);
    const destination = 'http://action.example:8080';
    const exemptions = ['service.internal:443'];

    expect(getActionTransport(destination, exemptions)).toEqual({
      httpAgent: tunnel,
      httpsAgent: tunnel,
      proxy: false,
    });
    expect(resolveProxy).toHaveBeenCalledWith(destination);
    expect(createTunnel).toHaveBeenCalledWith('http://proxy.internal:3128', exemptions);
  });

  it('guards direct connections when proxy resolution bypasses the destination', () => {
    const direct = { httpAgent: {}, httpsAgent: {} } as ReturnType<typeof createSSRFSafeAgents>;
    resolveProxy.mockReturnValueOnce('');
    createDirect.mockReturnValueOnce(direct);
    const exemptions = ['direct.internal:3000'];

    expect(getActionTransport('http://direct.internal:3000', exemptions)).toEqual({
      ...direct,
      proxy: false,
    });
    expect(createDirect).toHaveBeenCalledWith(exemptions, null, { blockLiteralHosts: true });
  });
});
