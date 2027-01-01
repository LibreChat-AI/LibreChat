const {
  canOpenProject,
  createScheduleFiles,
  createScheduleWriter,
  GenerationJobManager,
} = require('@librechat/api');
const { getLimits, isUserDeleting, deleteScheduleForOwner } = require('./index');
const { resolveAgentFireAccess } = require('./access');
const methods = require('~/models');

/** What writing a schedule needs, for the schedule routes and for the agents' schedule tools. */
const scheduleWrites = {
  preflightMCP: require('./mcp'),
  methods,
  getLimits,
  // Full fire-equivalent access check (not mere existence): the body-based agent
  // middleware is a no-op for schedule payloads (no `endpoint: 'agents'`), so
  // enforce the same role AGENTS:USE + resource VIEW (with manage:agents bypass)
  // the actual fire requires — otherwise a role without AGENTS:USE could schedule
  // runs the chat route rejects and walks toward auto-disable.
  canViewAgent: async (agentId, req) => (await resolveAgentFireAccess(agentId, req.user)) === 'ok',
  // Same scoped lookup the fire-time precheck uses, so a destination this write
  // accepts is one the next fire also accepts.
  canUseProject: (projectId, user) => canOpenProject(user, projectId, methods),
  ...createScheduleFiles(methods),
  // Durable account-deletion barrier. A one-shot disable scan cannot close the
  // create race, so every scheduling WRITE consults the user-level flag instead.
  isUserDeleting,
  isSignInRequired: (userId, needed) =>
    require('~/server/services/BackgroundSignIn').isBlocked('automations', userId, needed),
  // Where consent is on, a schedule is authorized in the same write that creates it.
  grant: (identity, choice, options) =>
    require('./consent').consent.service.grant(identity, choice, options),
};

/** What the agents' schedule tools need. */
const scheduleTools = {
  methods,
  writer: createScheduleWriter(scheduleWrites),
  deleteSchedule: deleteScheduleForOwner,
  jobs: GenerationJobManager,
  clientUrl: process.env.DOMAIN_CLIENT,
};

module.exports = { scheduleWrites, scheduleTools };
