const { createFixedPauseAccess } = require('@librechat/api');
const { getConvoOwnership } = require('~/models');
const { isScheduleLive } = require('~/server/services/Schedules');

module.exports = createFixedPauseAccess({ getConvoOwnership, isScheduleLive });
