jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  extractVariableName: jest.fn(),
}));

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
  },
}));

import { handleRateLimits } from './limits';
import { checkHealth, checkVariables, checkWebSearchConfig } from './checks';
import { logger } from '@librechat/data-schemas';
import { extractVariableName as extract } from 'librechat-data-provider';

const extractVariableName = extract as jest.MockedFunction<typeof extract>;

describe('checkHealth', () => {
  it.each([undefined, '', '   '])('skips the RAG probe when RAG_API_URL is %p', async (url) => {
    jest.replaceProperty(process, 'env', { ...process.env, RAG_API_URL: url });
    const probe = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('unreachable'));
    jest.clearAllMocks();

    await checkHealth();

    expect(logger.warn).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
  });
});

describe('checkWebSearchConfig', () => {
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    // Clear all mocks
    jest.clearAllMocks();

    // Store original environment
    originalEnv = process.env;

    // Reset process.env
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    // Restore original environment
    process.env = originalEnv;
  });

  describe('when webSearchConfig is undefined or null', () => {
    it('should return early without logging when config is undefined', () => {
      checkWebSearchConfig(undefined);

      expect(logger.debug).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('should return early without logging when config is null', () => {
      checkWebSearchConfig(null);

      expect(logger.debug).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
    });
  });

  describe('when config values are proper environment variable references', () => {
    it('should log debug message for each valid environment variable with value set', () => {
      const config = {
        serperApiKey: '${SERPER_API_KEY}',
        jinaApiKey: '${JINA_API_KEY}',
      };

      extractVariableName.mockReturnValueOnce('SERPER_API_KEY').mockReturnValueOnce('JINA_API_KEY');

      process.env.SERPER_API_KEY = 'test-serper-key';
      process.env.JINA_API_KEY = 'test-jina-key';

      checkWebSearchConfig(config);

      expect(extractVariableName).toHaveBeenCalledWith('${SERPER_API_KEY}');
      expect(extractVariableName).toHaveBeenCalledWith('${JINA_API_KEY}');
      expect(logger.debug).toHaveBeenCalledWith(
        'Web search serperApiKey: Using environment variable SERPER_API_KEY with value set',
      );
      expect(logger.debug).toHaveBeenCalledWith(
        'Web search jinaApiKey: Using environment variable JINA_API_KEY with value set',
      );
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('should log debug message for environment variables not set in environment', () => {
      const config = {
        cohereApiKey: '${COHERE_API_KEY}',
      };

      extractVariableName.mockReturnValue('COHERE_API_KEY');

      delete process.env.COHERE_API_KEY;

      checkWebSearchConfig(config);

      expect(logger.debug).toHaveBeenCalledWith(
        'Web search cohereApiKey: Using environment variable COHERE_API_KEY (not set in environment, user provided value)',
      );
      expect(logger.warn).not.toHaveBeenCalled();
    });
  });

  describe('when config values are literals instead of environment variable references', () => {
    const { extractVariableName: actualExtractVariableName } =
      jest.requireActual<typeof import('librechat-data-provider')>('librechat-data-provider');

    beforeEach(() => {
      extractVariableName.mockImplementation(actualExtractVariableName);
    });

    it('warns that a literal API key is a shared credential without repeating it', () => {
      checkWebSearchConfig({ serperApiKey: 'sk-1234567890abcdef' });

      expect(logger.warn).toHaveBeenCalledTimes(1);
      const [message] = (logger.warn as jest.Mock).mock.calls[0];
      expect(message).toContain('Web search serperApiKey holds a literal credential');
      expect(message).toContain(
        'More info: https://www.librechat.ai/docs/configuration/librechat_yaml/web_search',
      );
      expect(message).not.toContain('sk-123');
      expect(logger.debug).not.toHaveBeenCalled();
    });

    it('accepts a literal URL whose API key variable is unset', () => {
      delete process.env.FIRECRAWL_API_KEY;
      checkWebSearchConfig({
        firecrawlApiUrl: 'https://firecrawl.internal.example.com',
        firecrawlApiKey: '${FIRECRAWL_API_KEY}',
        searxngInstanceUrl: 'https://searx.example.com',
      });

      expect(logger.warn).not.toHaveBeenCalled();
    });

    it.each([
      { name: 'an environment key', envValue: 'fc-env-key' },
      { name: "each user's saved key", envValue: 'user_provided' },
    ])('warns when a literal URL is kept from $name', ({ envValue }) => {
      process.env.FIRECRAWL_API_KEY = envValue;

      checkWebSearchConfig({
        firecrawlApiUrl: 'https://firecrawl.internal.example.com',
        firecrawlApiKey: '${FIRECRAWL_API_KEY}',
      });

      expect(logger.warn).toHaveBeenCalledTimes(1);
      const [message] = (logger.warn as jest.Mock).mock.calls[0];
      expect(message).toContain(
        "Web search firecrawlApiUrl is set in librechat.yaml, but firecrawlApiKey comes from the environment or from each user's saved key",
      );
      expect(message).toContain(
        "firecrawlApiUrl is ignored and firecrawlApiKey goes to the provider's default URL",
      );
      expect(message).not.toContain('firecrawl.internal.example.com');
      expect(message).not.toContain('fc-env-key');
    });

    it('warns that a required literal URL gets no key from outside config', () => {
      process.env.SEARXNG_API_KEY = 'sx-env-key';

      checkWebSearchConfig({ searxngInstanceUrl: 'https://searx.example.com' });

      expect(logger.warn).toHaveBeenCalledTimes(1);
      const [message] = (logger.warn as jest.Mock).mock.calls[0];
      expect(message).toContain('requests to searxngInstanceUrl carry no searxngApiKey');
      expect(message).not.toContain('sx-env-key');
    });

    it('reads the default key reference when librechat.yaml leaves the key out', () => {
      process.env.KEENABLE_API_KEY = 'kn-env-key';

      checkWebSearchConfig({ keenableApiUrl: 'https://keenable.example.com/v1/search' });

      expect(logger.warn).toHaveBeenCalledTimes(1);
      const [message] = (logger.warn as jest.Mock).mock.calls[0];
      expect(message).toContain(
        "keenableApiUrl is ignored and keenableApiKey goes to the provider's default URL",
      );
    });

    it('warns that a user_provided literal is never read', () => {
      checkWebSearchConfig({ jinaApiKey: 'user_provided' });

      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Web search jinaApiKey is "user_provided"'),
      );
    });

    it('ignores literal values that need no explanation', () => {
      checkWebSearchConfig({ firecrawlVersion: 'v2', keenableApiUrl: '' });

      expect(logger.warn).not.toHaveBeenCalled();
    });
  });

  describe('when config contains mixed value types', () => {
    it('should only process string values and ignore non-string values', () => {
      const config = {
        serperApiKey: '${SERPER_API_KEY}',
        safeSearch: 1,
        scraperTimeout: 7500,
        jinaApiKey: 'actual-key',
      };

      extractVariableName.mockReturnValueOnce('SERPER_API_KEY').mockReturnValueOnce(null);

      process.env.SERPER_API_KEY = 'test-key';

      checkWebSearchConfig(config);

      expect(extractVariableName).toHaveBeenCalledTimes(2);
      expect(logger.debug).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledTimes(1);
    });
  });

  describe('edge cases', () => {
    it('should handle config with no web search keys', () => {
      const config = {
        someOtherKey: 'value',
        anotherKey: '${SOME_VAR}',
      };

      // eslint-disable-next-line @typescript-eslint/ban-ts-comment
      /** @ts-expect-error */
      checkWebSearchConfig(config);

      expect(extractVariableName).not.toHaveBeenCalled();
      expect(logger.debug).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
    });
  });
});

describe('handleRateLimits', () => {
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    // Store original environment
    originalEnv = process.env;

    // Reset process.env
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    // Restore original environment
    process.env = originalEnv;
  });

  it('should correctly set FILE_UPLOAD environment variables based on rate limits', () => {
    const rateLimits = {
      fileUploads: {
        ipMax: 100,
        ipWindowInMinutes: 60,
        userMax: 50,
        userWindowInMinutes: 30,
      },
    };

    handleRateLimits(rateLimits);

    // Verify that process.env has been updated according to the rate limits config
    expect(process.env.FILE_UPLOAD_IP_MAX).toEqual('100');
    expect(process.env.FILE_UPLOAD_IP_WINDOW).toEqual('60');
    expect(process.env.FILE_UPLOAD_USER_MAX).toEqual('50');
    expect(process.env.FILE_UPLOAD_USER_WINDOW).toEqual('30');
  });

  it('should correctly set IMPORT environment variables based on rate limits', () => {
    const rateLimits = {
      conversationsImport: {
        ipMax: 150,
        ipWindowInMinutes: 60,
        userMax: 50,
        userWindowInMinutes: 30,
      },
    };

    handleRateLimits(rateLimits);

    // Verify that process.env has been updated according to the rate limits config
    expect(process.env.IMPORT_IP_MAX).toEqual('150');
    expect(process.env.IMPORT_IP_WINDOW).toEqual('60');
    expect(process.env.IMPORT_USER_MAX).toEqual('50');
    expect(process.env.IMPORT_USER_WINDOW).toEqual('30');
  });

  it('should not modify FILE_UPLOAD environment variables without rate limits', () => {
    // Setup initial environment variables
    process.env.FILE_UPLOAD_IP_MAX = '10';
    process.env.FILE_UPLOAD_IP_WINDOW = '15';
    process.env.FILE_UPLOAD_USER_MAX = '5';
    process.env.FILE_UPLOAD_USER_WINDOW = '20';

    const initialEnv = { ...process.env };

    handleRateLimits({});

    // Expect environment variables to remain unchanged
    expect(process.env.FILE_UPLOAD_IP_MAX).toEqual(initialEnv.FILE_UPLOAD_IP_MAX);
    expect(process.env.FILE_UPLOAD_IP_WINDOW).toEqual(initialEnv.FILE_UPLOAD_IP_WINDOW);
    expect(process.env.FILE_UPLOAD_USER_MAX).toEqual(initialEnv.FILE_UPLOAD_USER_MAX);
    expect(process.env.FILE_UPLOAD_USER_WINDOW).toEqual(initialEnv.FILE_UPLOAD_USER_WINDOW);
  });

  it('should not modify IMPORT environment variables without rate limits', () => {
    // Setup initial environment variables
    process.env.IMPORT_IP_MAX = '10';
    process.env.IMPORT_IP_WINDOW = '15';
    process.env.IMPORT_USER_MAX = '5';
    process.env.IMPORT_USER_WINDOW = '20';

    const initialEnv = { ...process.env };

    handleRateLimits({});

    // Expect environment variables to remain unchanged
    expect(process.env.IMPORT_IP_MAX).toEqual(initialEnv.IMPORT_IP_MAX);
    expect(process.env.IMPORT_IP_WINDOW).toEqual(initialEnv.IMPORT_IP_WINDOW);
    expect(process.env.IMPORT_USER_MAX).toEqual(initialEnv.IMPORT_USER_MAX);
    expect(process.env.IMPORT_USER_WINDOW).toEqual(initialEnv.IMPORT_USER_WINDOW);
  });

  it('should handle undefined rateLimits parameter', () => {
    // Setup initial environment variables
    process.env.FILE_UPLOAD_IP_MAX = 'initial';
    process.env.IMPORT_IP_MAX = 'initial';

    handleRateLimits(undefined);

    // Should not modify any environment variables
    expect(process.env.FILE_UPLOAD_IP_MAX).toEqual('initial');
    expect(process.env.IMPORT_IP_MAX).toEqual('initial');
  });

  it('should handle partial rate limit configurations', () => {
    const rateLimits = {
      fileUploads: {
        ipMax: 200,
        // Only setting ipMax, other properties undefined
      },
    };

    handleRateLimits(rateLimits);

    expect(process.env.FILE_UPLOAD_IP_MAX).toEqual('200');
    // Other FILE_UPLOAD env vars should not be set
    expect(process.env.FILE_UPLOAD_IP_WINDOW).toBeUndefined();
    expect(process.env.FILE_UPLOAD_USER_MAX).toBeUndefined();
    expect(process.env.FILE_UPLOAD_USER_WINDOW).toBeUndefined();
  });

  it('should correctly set TTS and STT environment variables based on rate limits', () => {
    const rateLimits = {
      tts: {
        ipMax: 75,
        ipWindowInMinutes: 45,
        userMax: 25,
        userWindowInMinutes: 15,
      },
      stt: {
        ipMax: 80,
        ipWindowInMinutes: 50,
        userMax: 30,
        userWindowInMinutes: 20,
      },
    };

    handleRateLimits(rateLimits);

    // Verify TTS environment variables
    expect(process.env.TTS_IP_MAX).toEqual('75');
    expect(process.env.TTS_IP_WINDOW).toEqual('45');
    expect(process.env.TTS_USER_MAX).toEqual('25');
    expect(process.env.TTS_USER_WINDOW).toEqual('15');

    // Verify STT environment variables
    expect(process.env.STT_IP_MAX).toEqual('80');
    expect(process.env.STT_IP_WINDOW).toEqual('50');
    expect(process.env.STT_USER_MAX).toEqual('30');
    expect(process.env.STT_USER_WINDOW).toEqual('20');
  });

  it('should set authenticated agent-event admission limits', () => {
    handleRateLimits({
      agentEvents: {
        userMax: 80,
        userWindowInMinutes: 2,
      },
    });

    expect(process.env.AGENT_EVENT_USER_MAX).toEqual('80');
    expect(process.env.AGENT_EVENT_USER_WINDOW).toEqual('2');
  });

  it('should set agent run limits', () => {
    handleRateLimits({
      agentRuns: {
        userMax: 30,
        userWindowInMinutes: 2,
        keyMax: 10,
        keyWindowInMinutes: 3,
        concurrentMax: 4,
        concurrentLeaseInSeconds: 120,
      },
    });

    expect(process.env.AGENT_RUN_USER_MAX).toEqual('30');
    expect(process.env.AGENT_RUN_USER_WINDOW).toEqual('2');
    expect(process.env.AGENT_RUN_KEY_MAX).toEqual('10');
    expect(process.env.AGENT_RUN_KEY_WINDOW).toEqual('3');
    expect(process.env.AGENT_RUN_CONCURRENT_MAX).toEqual('4');
    expect(process.env.AGENT_RUN_CONCURRENT_LEASE).toEqual('120');
  });

  it('should set the prompt resolve rate limit', () => {
    handleRateLimits({
      promptResolve: {
        userMax: 30,
        userWindowInMinutes: 2,
      },
    });

    expect(process.env.PROMPT_RESOLVE_USER_MAX).toEqual('30');
    expect(process.env.PROMPT_RESOLVE_USER_WINDOW).toEqual('2');
  });
});

describe('checkVariables startup warnings', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = {
      ...originalEnv,
      JWT_SECRET: 'a'.repeat(64),
      JWT_REFRESH_SECRET: 'b'.repeat(64),
    };
    delete process.env.LDAP_URL;
    delete process.env.LDAP_STARTTLS;
    delete process.env.ALLOW_PASSWORD_RESET;
    delete process.env.CHECK_BALANCE;
    delete process.env.START_BALANCE;
    delete process.env.GOOGLE_API_KEY;
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it.each([
    ['single remote ldap://', 'ldap://directory.example.com:389'],
    ['remote ldap:// alongside ldaps://', 'ldaps://primary.example.com ldap://backup.example.com'],
    ['comma-separated local and remote ldap://', 'ldap://127.0.0.1:389, ldap://remote.example.com'],
    ['non-loopback 128.0.0.1', 'ldap://128.0.0.1:389'],
    ['hostname that starts with localhost', 'ldap://localhost.example.com:389'],
  ])('warns at startup for %s without StartTLS', (_label, ldapUrl) => {
    process.env.LDAP_URL = ldapUrl;

    checkVariables();

    expect(logger.warn).toHaveBeenCalledTimes(1);
    const [message] = (logger.warn as jest.Mock).mock.calls[0];
    expect(message).toContain('LDAP_URL');
    expect(message).toContain('LDAP_STARTTLS');
    expect(message).not.toContain('example.com');
  });

  it.each([
    ['missing LDAP_URL', undefined, undefined],
    ['blank LDAP_URL', '   ', undefined],
    ['ldaps://', 'ldaps://directory.example.com:636', undefined],
    ['ldap:// with StartTLS enabled', 'ldap://directory.example.com:389', 'true'],
    ['localhost', 'ldap://localhost:389', undefined],
    ['hostless ldap:///', 'ldap:/// ldap:///dc=example,dc=com', undefined],
    ['127.0.0.0/8 loopback', 'ldap://127.0.0.1:389 ldap://127.42.0.9:389', undefined],
    ['IPv6 loopback', 'ldap://[::1]:389', undefined],
    [
      'local ldap:// alongside ldaps://',
      'ldap://localhost:389, ldaps://remote.example.com:636',
      undefined,
    ],
  ])('does not warn for %s', (_label, ldapUrl, startTls) => {
    if (ldapUrl !== undefined) process.env.LDAP_URL = ldapUrl;
    if (startTls !== undefined) process.env.LDAP_STARTTLS = startTls;

    checkVariables();

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it.each(['JWT_SECRET', 'JWT_REFRESH_SECRET'] as const)(
    'warns once when %s is very short, without the value or its length',
    (setting) => {
      const shortValue = 'tiny-secret-17chr';
      process.env[setting] = shortValue;

      expect(() => checkVariables()).not.toThrow();

      expect(logger.warn).toHaveBeenCalledTimes(1);
      const [message] = (logger.warn as jest.Mock).mock.calls[0];
      expect(message).toContain(setting);
      expect(message).not.toContain(shortValue);
      expect(message).not.toContain(String(shortValue.length));
    },
  );

  it('does not warn when JWT secrets are missing, blank, or at least 32 characters', () => {
    delete process.env.JWT_SECRET;
    process.env.JWT_REFRESH_SECRET = '   ';
    checkVariables();
    expect(logger.warn).not.toHaveBeenCalled();

    process.env.JWT_SECRET = 'a'.repeat(32);
    process.env.JWT_REFRESH_SECRET = 'b'.repeat(32);
    checkVariables();
    expect(logger.warn).not.toHaveBeenCalled();
  });
});
