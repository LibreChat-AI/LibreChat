import dns from 'node:dns';
import type { TCustomConfig } from 'librechat-data-provider';
import { getPrivateAddressIssues } from './addresses';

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

describe('getPrivateAddressIssues', () => {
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
    expect(getPrivateAddressIssues({ candidate, stored: null, yaml: {} })).toEqual([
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
      getPrivateAddressIssues({ candidate, stored: null, yaml: document({ endpoints }) });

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
    expect(getPrivateAddressIssues({ candidate, stored: null, yaml: {} })).toEqual([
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
    expect(getPrivateAddressIssues({ candidate, stored: null, yaml: {} })).toHaveLength(1);
  });

  it('leaves an address the document already held alone, wherever its entry moved', () => {
    const local = { name: 'Local', baseURL: PRIVATE };
    const added = { name: 'New', baseURL: PRIVATE };
    expect(
      getPrivateAddressIssues({ candidate: custom(added, local), stored: custom(local), yaml: {} }),
    ).toEqual([issue(['endpoints', 'custom', '0', 'baseURL'], '10.0.0.5:11434')]);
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
    expect(getPrivateAddressIssues({ candidate, stored: null, yaml: {} })).toEqual([]);
    expect(resolve).not.toHaveBeenCalled();
    resolve.mockRestore();
  });
});
