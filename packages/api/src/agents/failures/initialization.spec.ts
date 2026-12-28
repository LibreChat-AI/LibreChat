import { ErrorTypes } from 'librechat-data-provider';
import { getInitializationFailure } from './initialization';
import { PreflightError } from '../authority/readiness';

describe('getInitializationFailure', () => {
  it('removes a key from the words it answers with and saves', () => {
    const error = Object.assign(new Error('Refused AIzaMADEUP-0000000000000'), {
      code: ErrorTypes.RESOURCE_RECOVERY_REQUIRED,
    });

    expect(getInitializationFailure(error)).toEqual({
      status: 409,
      code: ErrorTypes.RESOURCE_RECOVERY_REQUIRED,
      type: ErrorTypes.HOST_ERROR,
      error: 'Refused AIza[REDACTED]',
    });
  });

  it('keeps the card of a refused MCP sign-in for that refusal', () => {
    const refusal = new PreflightError([
      { server: 'calendar', status: 'mcp_reauth_required', signInRefused: true },
    ]);

    expect(getInitializationFailure(refusal)).toMatchObject({
      type: ErrorTypes.MCP_SIGN_IN_REFUSED,
      servers: ['calendar'],
    });
  });

  it('leaves a failure with no status of its own to the caller', () => {
    expect(getInitializationFailure(new Error('Unexpected'))).toBeNull();
  });
});
