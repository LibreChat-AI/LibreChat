const { createAgentRunBalance } = require('@librechat/api');
const { logViolation } = require('~/cache');
const db = require('~/models');

/** Balance admission for runs started through the agents API (`/api/agents/v1`). */
module.exports = createAgentRunBalance({
  getAgent: db.getAgent,
  getMultiplier: db.getMultiplier,
  reserveBalance: db.reserveBalance,
  renewBalanceReservation: db.renewBalanceReservation,
  takeBalanceReservation: db.takeBalanceReservation,
  releaseBalanceReservation: db.releaseBalanceReservation,
  logViolation,
});
