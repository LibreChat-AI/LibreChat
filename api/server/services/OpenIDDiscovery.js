const { createOpenIdDiscoveryTrigger } = require('@librechat/api');

/** Shared by OpenID registration at startup and the back-channel logout receiver. */
module.exports = createOpenIdDiscoveryTrigger();
