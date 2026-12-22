import { TWO_FACTOR_FEDERATED_LOGIN_BLOCKED_CODE } from 'librechat-data-provider';
import getLoginError from '../getLoginError';

describe('getLoginError', () => {
  /**
   * A refused federated password login is also a 403, so it has to win over the ban case; that
   * mapping is the only thing standing between the user and a false "account banned" message.
   */
  it('reports a refused federated password login rather than a ban', () => {
    expect(getLoginError(TWO_FACTOR_FEDERATED_LOGIN_BLOCKED_CODE)).toBe(
      'com_auth_error_login_federated_two_factor',
    );
  });
});
