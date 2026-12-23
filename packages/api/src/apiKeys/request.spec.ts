import { MAX_KEY_NAME_LENGTH, MAX_KEY_VALUE_LENGTH, parseUserKeyRequest } from './request';

const valid = { name: 'openAI', value: 'sk-test' };

describe('parseUserKeyRequest', () => {
  it.each([
    ['a plain key', valid],
    ['a custom endpoint name', { ...valid, name: 'My Provider (EU) / v2' }],
    ['the archive names', { ...valid, name: 'azureAssistants' }],
    ['a JSON value', { ...valid, value: JSON.stringify({ apiKey: 'k', baseURL: 'https://a' }) }],
    ['an ISO expiry', { ...valid, expiresAt: '2030-01-01T00:00:00.000Z' }],
    ['a numeric expiry', { ...valid, expiresAt: 1_900_000_000_000 }],
    ['an empty expiry', { ...valid, expiresAt: '' }],
    ['a null expiry', { ...valid, expiresAt: null }],
    [
      'values at the limits',
      {
        name: 'n'.repeat(MAX_KEY_NAME_LENGTH),
        value: 'v'.repeat(MAX_KEY_VALUE_LENGTH),
      },
    ],
  ])('accepts %s', (_label, body) => {
    expect(parseUserKeyRequest(body)).toMatchObject({ ok: true, value: body });
  });

  it.each([
    ['no body', null],
    ['no name', { value: 'sk-test' }],
    ['an empty name', { ...valid, name: '' }],
    ['a name that is not a string', { ...valid, name: { $ne: null } }],
    ['a name that is too long', { ...valid, name: 'n'.repeat(MAX_KEY_NAME_LENGTH + 1) }],
    ['no value', { name: 'openAI' }],
    ['a value that is not a string', { ...valid, value: { apiKey: 'k' } }],
    ['a value that is too long', { ...valid, value: 'v'.repeat(MAX_KEY_VALUE_LENGTH + 1) }],
    ['an expiry that is not a date', { ...valid, expiresAt: 'soon' }],
    ['an expiry of the wrong type', { ...valid, expiresAt: true }],
  ])('refuses %s', (_label, body) => {
    expect(parseUserKeyRequest(body)).toMatchObject({ ok: false });
  });
});
