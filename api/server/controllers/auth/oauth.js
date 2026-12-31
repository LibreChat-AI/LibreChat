const externalSignIn = require('~/server/services/ExternalSignIn');

/** Answers a provider's callback; `redirectUri` is where the browser goes once it is signed in. */
const createOAuthHandler = (redirectUri = process.env.DOMAIN_CLIENT) =>
  externalSignIn.createHandler(redirectUri);

module.exports = { createOAuthHandler };
