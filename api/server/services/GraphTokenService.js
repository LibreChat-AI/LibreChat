const { exchangeOboToken } = require('./OboTokenService');

/** A token for Microsoft Graph is made like any other. The caller reports a failure. */
module.exports = {
  getGraphApiToken: exchangeOboToken,
};
