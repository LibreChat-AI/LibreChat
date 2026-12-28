import { ErrorTypes } from 'librechat-data-provider';
import { getInitializationFailure } from './initialization';

describe('getInitializationFailure', () => {
  it('removes a key from the words it answers with and saves', () => {
    const error = Object.assign(new Error('Refused AIzaMADEUP-0000000000000'), {
      code: ErrorTypes.RESOURCE_RECOVERY_REQUIRED,
    });

    expect(getInitializationFailure(error)).toEqual({
      status: 409,
      code: ErrorTypes.RESOURCE_RECOVERY_REQUIRED,
      error: 'Refused AIza[REDACTED]',
    });
  });

  it('leaves a failure with no status of its own to the caller', () => {
    expect(getInitializationFailure(new Error('Unexpected'))).toBeNull();
  });
});
