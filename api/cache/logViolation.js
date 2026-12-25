const {
  isEnabled,
  getViolationUser,
  reportRunViolation,
  appendViolationLog,
  incrementViolationCount,
} = require('@librechat/api');
const { ViolationTypes } = require('librechat-data-provider');
const getLogStores = require('./getLogStores');
const banViolation = require('./banViolation');

/**
 * Logs the violation, unless the server's own trigger host sent the request.
 *
 * @param {Object} req - Express request object containing user information.
 * @param {Object} res - Express response object.
 * @param {string} type - The type of violation.
 * @param {Object} errorMessage - The error message to log.
 * @param {number | string} [score=1] - The severity of the violation. Defaults to 1
 */
const logViolation = async (req, res, type, errorMessage, score = 1) => {
  const userId = getViolationUser(req);
  if (!userId) {
    return;
  }
  /* A run in a process of its own has the web process count it, and ban the user. */
  if (await reportRunViolation(res, type, errorMessage, score)) {
    return;
  }
  const logs = getLogStores(ViolationTypes.GENERAL);
  const violationLogs = getLogStores(type);
  const key = isEnabled(process.env.USE_REDIS) ? `${type}:${userId}` : userId;

  const { prevCount, count: violationCount } = await incrementViolationCount(
    violationLogs,
    key,
    score,
  );

  errorMessage.user_id = userId;
  errorMessage.prev_count = prevCount;
  errorMessage.violation_count = violationCount;
  errorMessage.date = new Date().toISOString();

  await banViolation(req, res, errorMessage);
  delete errorMessage.user_id;
  await appendViolationLog(logs, key, errorMessage, req.config?.violationLog?.maxEntries);
};

module.exports = logViolation;
