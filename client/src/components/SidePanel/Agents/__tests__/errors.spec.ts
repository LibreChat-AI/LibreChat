import { AxiosError, AxiosHeaders } from 'axios';
import type { TranslationKeys } from '~/hooks';
import { getActionErrorMessage } from '../errors';

const localize = (key: TranslationKeys): string => `localized:${key}`;

function refuse(data: { code?: string; message: string }): AxiosError {
  const config = { headers: new AxiosHeaders() };
  const response = { data, config, status: 400, statusText: 'Bad Request', headers: {} };
  return new AxiosError(data.message, 'ERR_BAD_REQUEST', config, null, response);
}

describe('getActionErrorMessage', () => {
  it.each([
    ['ACTION_DOMAIN_NOT_ALLOWED', 'com_ui_action_domain_not_allowed'],
    ['ACTION_ADDRESS_NOT_ALLOWED', 'com_ui_action_address_not_allowed'],
  ])('localizes %s', (code, key) => {
    expect(getActionErrorMessage(refuse({ code, message: 'English text' }), localize)).toBe(
      `localized:${key}`,
    );
  });

  it('keeps the message of any other failure and falls back to the general text', () => {
    expect(getActionErrorMessage(refuse({ message: 'Invalid OpenAPI spec' }), localize)).toBe(
      'Invalid OpenAPI spec',
    );
    const config = { headers: new AxiosHeaders() };
    const oversized = new AxiosError(
      'Request failed with status code 413',
      'ERR_BAD_REQUEST',
      config,
      null,
      {
        data: { code: 'request_too_large', message: 'Request body is too large' },
        config,
        status: 413,
        statusText: 'Payload Too Large',
        headers: {},
      },
    );
    expect(getActionErrorMessage(oversized, localize)).toBe(
      'localized:com_error_request_too_large',
    );
    expect(
      getActionErrorMessage(
        refuse({ code: 'unsupported_charset', message: 'Unsupported charset' }),
        localize,
      ),
    ).toBe('localized:com_error_request_unsupported');
    expect(getActionErrorMessage(undefined, localize)).toBe('localized:com_ui_update_action_error');
  });
});
