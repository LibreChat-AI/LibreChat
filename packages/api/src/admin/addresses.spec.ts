import dns from 'node:dns';
import type { TCustomConfig } from 'librechat-data-provider';
import { getStoredAddressIssues } from './addresses';

const PRIVATE = 'http://10.0.0.5:11434/v1';

/** `sections` as a stored document holds them: only what a write sends. */
const document = (sections: Record<string, unknown>) => sections as Partial<TCustomConfig>;

const custom = (...entries: Array<Record<string, unknown>>) =>
  document({ endpoints: { custom: entries } });

const issue = (segments: string[], address: string) => ({
  path: segments.join('.'),
  segments,
  code: 'custom',
  params: { reason: 'private_address', address },
});

describe('getStoredAddressIssues', () => {
  it('names each private address by its field and its host and port', () => {
    const candidate = document({
      endpoints: {
        custom: [
          { name: 'Public', baseURL: 'https://api.example.com/v1' },
          { name: 'Local', baseURL: PRIVATE, addParams: { anthropicApiUrl: 'http://ollama:1' } },
        ],
        azureOpenAI: {
          groups: [{ group: 'eu', baseURL: 'http://localhost:8080/openai' }],
          groupMap: { us: { baseURL: 'https://box.internal/openai' } },
        },
      },
      summarization: { parameters: { baseURL: 'http://127.0.0.1/v1' } },
    });
    expect(getStoredAddressIssues({ candidate, stored: null, yaml: {} })).toEqual([
      issue(['endpoints', 'custom', '1', 'baseURL'], '10.0.0.5:11434'),
      issue(['endpoints', 'custom', '1', 'addParams', 'anthropicApiUrl'], 'ollama:1'),
      issue(['endpoints', 'azureOpenAI', 'groups', '0', 'baseURL'], 'localhost:8080'),
      issue(['endpoints', 'azureOpenAI', 'groupMap', 'us', 'baseURL'], 'box.internal:443'),
      issue(['summarization', 'parameters', 'baseURL'], '127.0.0.1:80'),
    ]);
  });

  it('accepts what librechat.yaml exempts, or gives the same entry', () => {
    const candidate = custom({ name: 'ollama', baseURL: PRIVATE });
    const refused = [issue(['endpoints', 'custom', '0', 'baseURL'], '10.0.0.5:11434')];
    const against = (endpoints: Record<string, unknown>) =>
      getStoredAddressIssues({ candidate, stored: null, yaml: document({ endpoints }) });

    expect(against({ allowedAddresses: ['10.0.0.5:11434'] })).toEqual([]);
    expect(against({ allowedAddresses: ['10.0.0.5:80'] })).toEqual(refused);
    expect(against({ custom: [{ name: 'Ollama', baseURL: PRIVATE }] })).toEqual([]);
    expect(against({ custom: [{ name: 'Other', baseURL: PRIVATE }] })).toEqual(refused);
  });

  it('reads the host in front of a variable that only fills in the path', () => {
    const baseURL = 'http://10.0.0.5:8080/openai/deployments/${DEPLOYMENT_NAME}';
    const candidate = document({
      endpoints: { azureOpenAI: { groups: [{ group: 'eu', baseURL }] } },
    });
    expect(getStoredAddressIssues({ candidate, stored: null, yaml: {} })).toEqual([
      issue(['endpoints', 'azureOpenAI', 'groups', '0', 'baseURL'], '10.0.0.5:8080'),
    ]);
  });

  it('takes an exemption from librechat.yaml alone', () => {
    const candidate = document({
      endpoints: {
        allowedAddresses: ['10.0.0.5:11434'],
        custom: [{ name: 'Local', baseURL: PRIVATE }],
      },
    });
    expect(getStoredAddressIssues({ candidate, stored: null, yaml: {} })).toHaveLength(1);
  });

  it('leaves an address the document already held alone, wherever its entry moved', () => {
    const local = { name: 'Local', baseURL: PRIVATE };
    const added = { name: 'New', baseURL: PRIVATE };
    expect(
      getStoredAddressIssues({ candidate: custom(added, local), stored: custom(local), yaml: {} }),
    ).toEqual([issue(['endpoints', 'custom', '0', 'baseURL'], '10.0.0.5:11434')]);
  });

  it('asks for a code environment in librechat.yaml while its requests carry a token', () => {
    const baseURL = 'https://code.example.com/v1';
    const sessions = (...urls: string[]) =>
      document({
        endpoints: {
          agents: {
            statefulCodeSessions: {
              environments: urls.map((url, index) => ({ id: `box-${index}`, baseURL: url })),
            },
          },
        },
      });
    const at = (index: number) => [
      ...['endpoints', 'agents', 'statefulCodeSessions', 'environments'],
      String(index),
      'baseURL',
    ];
    const candidate = sessions(
      'https://code.example.com:443/v1/',
      'https://new.example.com',
      PRIVATE,
    );
    const yaml = sessions(baseURL);
    const unlisted = (index: number) => ({
      ...issue(at(index), ''),
      params: { reason: 'unlisted_code_environment' },
    });
    const { CODEAPI_JWT_ENABLED } = process.env;
    try {
      process.env.CODEAPI_JWT_ENABLED = 'true';
      expect(getStoredAddressIssues({ candidate, stored: null, yaml })).toEqual([
        unlisted(1),
        unlisted(2),
      ]);
      expect(getStoredAddressIssues({ candidate, stored: candidate, yaml })).toEqual([]);
      process.env.CODEAPI_JWT_ENABLED = 'false';
      expect(getStoredAddressIssues({ candidate, stored: null, yaml })).toEqual([
        issue(at(2), '10.0.0.5:11434'),
      ]);
    } finally {
      if (CODEAPI_JWT_ENABLED == null) delete process.env.CODEAPI_JWT_ENABLED;
      else process.env.CODEAPI_JWT_ENABLED = CODEAPI_JWT_ENABLED;
    }
  });

  it('answers alike for names that do and do not resolve, without asking', () => {
    const resolve = jest.spyOn(dns, 'lookup');
    const candidate = custom(
      { name: 'A', baseURL: 'https://db.corp.example.com/v1' },
      { name: 'B', baseURL: 'https://missing.corp.example.com/v1' },
      { name: 'C', baseURL: 'user_provided' },
      { name: 'D', baseURL: 'http://${OLLAMA_HOST}:11434/v1' },
      { name: 'E', baseURL: 'http://10.0.0.5:${OLLAMA_PORT}/v1' },
    );
    expect(getStoredAddressIssues({ candidate, stored: null, yaml: {} })).toEqual([]);
    expect(resolve).not.toHaveBeenCalled();
    resolve.mockRestore();
  });
});
