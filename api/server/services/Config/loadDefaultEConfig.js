const { createDefaultEndpointsLoader } = require('@librechat/api');
const loadAsyncEndpoints = require('./loadAsyncEndpoints');
const { config } = require('./EndpointService');

module.exports = createDefaultEndpointsLoader({ config, loadAsyncEndpoints });
