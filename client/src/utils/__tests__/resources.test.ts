jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: jest.fn(),
}));

import { ResourceType, apiBaseUrl } from 'librechat-data-provider';
import { RESOURCE_CONFIGS } from '../resources';

describe('RESOURCE_CONFIGS', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('REMOTE_AGENT getResourceUrl', () => {
    it('returns the Open Responses endpoint for standard root deployments', () => {
      (apiBaseUrl as jest.Mock).mockReturnValue('');
      const getUrl = RESOURCE_CONFIGS[ResourceType.REMOTE_AGENT]?.getResourceUrl;
      expect(getUrl?.('agent123')).toBe('http://localhost:3080/api/agents/v1/responses');
    });

    it('includes the base path for subdirectory deployments', () => {
      (apiBaseUrl as jest.Mock).mockReturnValue('/librechat');
      const getUrl = RESOURCE_CONFIGS[ResourceType.REMOTE_AGENT]?.getResourceUrl;
      expect(getUrl?.('agent123')).toBe('http://localhost:3080/librechat/api/agents/v1/responses');
    });

    it('normalizes trailing slashes in the base URL', () => {
      const getUrl = RESOURCE_CONFIGS[ResourceType.REMOTE_AGENT]?.getResourceUrl;
      (apiBaseUrl as jest.Mock).mockReturnValue('/');
      expect(getUrl?.('agent123')).toBe('http://localhost:3080/api/agents/v1/responses');

      (apiBaseUrl as jest.Mock).mockReturnValue('/librechat/');
      expect(getUrl?.('agent123')).toBe('http://localhost:3080/librechat/api/agents/v1/responses');
    });

    it('preserves an absolute origin in the base URL', () => {
      (apiBaseUrl as jest.Mock).mockReturnValue('https://chat.example.com/librechat/');
      const getUrl = RESOURCE_CONFIGS[ResourceType.REMOTE_AGENT]?.getResourceUrl;
      expect(getUrl?.('agent123')).toBe(
        'https://chat.example.com/librechat/api/agents/v1/responses',
      );
    });
  });

  describe('AGENT getResourceUrl', () => {
    it('returns the agent chat URL for standard root deployments', () => {
      (apiBaseUrl as jest.Mock).mockReturnValue('');
      const getUrl = RESOURCE_CONFIGS[ResourceType.AGENT]?.getResourceUrl;
      expect(getUrl?.('agent123')).toBe('http://localhost:3080/c/new?agent_id=agent123');
    });

    it('includes the base path for subdirectory deployments', () => {
      (apiBaseUrl as jest.Mock).mockReturnValue('/librechat');
      const getUrl = RESOURCE_CONFIGS[ResourceType.AGENT]?.getResourceUrl;
      expect(getUrl?.('agent123')).toBe('http://localhost:3080/librechat/c/new?agent_id=agent123');
    });

    it('encodes special characters in agentId', () => {
      (apiBaseUrl as jest.Mock).mockReturnValue('/librechat');
      const getUrl = RESOURCE_CONFIGS[ResourceType.AGENT]?.getResourceUrl;
      expect(getUrl?.('agent/1&foo=bar#baz')).toBe(
        'http://localhost:3080/librechat/c/new?agent_id=agent%2F1%26foo%3Dbar%23baz',
      );
    });
  });
});
