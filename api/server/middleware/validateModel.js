const { createValidateModel } = require('@librechat/api');
const { getModelsConfig } = require('~/server/controllers/ModelController');
const { getEndpointsConfig } = require('~/server/services/Config');
const { logViolation } = require('~/cache');

module.exports = createValidateModel({ getEndpointsConfig, getModelsConfig, logViolation });
