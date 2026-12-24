const { canOpenProject, SCHEDULE_FILE_HOLD, createScheduleWriter } = require('@librechat/api');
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
  filterOwnedFileIds: async (fileIds, userId) => {
    const files = await methods.getFiles({ file_id: { $in: fileIds }, user: userId }, null, {
      file_id: 1,
    });
    return (files ?? []).map((file) => file.file_id);
  },
  markFilesUsed: async (fileIds, userId) => {
    // BOUNDED renewable hold (extendFilesTTL), not a permanent `$unset` of the upload
    // TTL: permanence made a schedule deleted before its first run, an edit that
    // replaced file_ids, or a failed creation leak the upload forever, since nothing
    // ever restored an expiry. The first fire that actually SENDS the file clears its
    // TTL through the ordinary consumption path; until then the hold is renewed at
    // create/edit and each fire preflight, and lapses when the schedule stops touching
    // it. Files already made permanent by a real send are skipped by construction.
    // Idempotent, and never touches the usage counter (a retention is not a consumption).
    // Then VERIFY every requested file still exists: one can be deleted between the
    // ownership check and here, and a silent success would persist a schedule whose
    // attachments the first fire drops. Existence is the check — not the hold's
    // modified-count, which reads 0 for an already-permanent or already-held file.
    const unique = [...new Set(fileIds)];
    await methods.extendFilesTTL(unique, SCHEDULE_FILE_HOLD, { user: userId });
    const files = await methods.getFiles({ file_id: { $in: unique }, user: userId }, null, {
      file_id: 1,
    });
    const present = (files ?? []).length;
    if (present !== unique.length) {
      throw new Error(`attachment retention incomplete: ${present}/${unique.length} files exist`);
    }
  },
  // Durable account-deletion barrier. A one-shot disable scan cannot close the
  // create race, so every scheduling WRITE consults the user-level flag instead.
  isUserDeleting,
  isSignInRequired: (userId) =>
    require('~/server/services/BackgroundSignIn').isBlocked('automations', userId),
  // Where consent is on, a schedule is authorized in the same write that creates it.
  grant: (identity, choice, options) =>
    require('./consent').consent.service.grant(identity, choice, options),
};

/** What the agents' schedule tools need. */
const scheduleTools = {
  methods,
  writer: createScheduleWriter(scheduleWrites),
  deleteSchedule: deleteScheduleForOwner,
  clientUrl: process.env.DOMAIN_CLIENT,
};

module.exports = { scheduleWrites, scheduleTools };
