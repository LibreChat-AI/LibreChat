const express = require('express');
const { Permissions, PermissionTypes } = require('librechat-data-provider');
const {
  isEnabled,
  SCHEDULE_FILE_HOLD,
  generateCheckAccess,
  createSchedulesHandlers,
  createFixedPauseHandler,
  createFixedStopHandlers,
  createFixedStreamHandler,
  GenerationJobManager,
  rejectClusteredScheduleWrites,
} = require('@librechat/api');
const { protectChatReplayTelemetry } = require('@librechat/api/telemetry');
const { requireJwtAuth, configMiddleware, messageIpLimiter } = require('~/server/middleware');
const {
  getLimits,
  fireScheduleNow,
  deleteScheduleForOwner,
  isUserDeleting,
} = require('~/server/services/Schedules');
const { resolveAgentFireAccess } = require('~/server/services/Schedules/access');
const canAccessFixedPause = require('~/server/services/Schedules/pause');
const methods = require('~/models');

const { getRoleByName } = methods;

const router = express.Router();
router.use(requireJwtAuth, rejectClusteredScheduleWrites);
router.use(configMiddleware);

const checkSchedulesAccess = generateCheckAccess({
  permissionType: PermissionTypes.SCHEDULES,
  permissions: [Permissions.USE],
  getRoleByName,
});
const checkSchedulesCreate = generateCheckAccess({
  permissionType: PermissionTypes.SCHEDULES,
  permissions: [Permissions.USE, Permissions.CREATE],
  getRoleByName,
});

const handlers = createSchedulesHandlers({
  preflightMCP: require('~/server/services/Schedules/mcp'),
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
  canUseProject: async (projectId, userId) =>
    (await methods.getChatProject(userId, projectId)) != null,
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
  fireNow: fireScheduleNow,
  // Quiesce-then-erase delete: stops new claims, settles provably job-less runs
  // synchronously, aborts live ones, and reports honestly (see ScheduleDeleteResult);
  // a delivered abort erases on the generation's own outcome write, in any topology.
  deleteSchedule: async (id, userId) => {
    const result = await deleteScheduleForOwner(id, userId);
    if (result !== 'not_found') {
      await require('~/server/services/Schedules/obo').purgeSchedule(userId, id);
    }
    return result;
  },
  // Durable account-deletion barrier. A one-shot disable scan cannot close the
  // create race, so every scheduling WRITE consults the user-level flag instead.
  isUserDeleting,
  // Where consent is on, a schedule is authorized in the same write that creates it.
  grant: (identity, choice, options) =>
    require('~/server/services/Schedules/consent').consent.service.grant(identity, choice, options),
  renew: (identity, choice, revision, options) =>
    require('~/server/services/Schedules/consent').consent.service.renew(
      identity,
      choice,
      revision,
      options,
    ),
});

const consentHost = require('~/server/services/Schedules/consent').consent;

/** Before the `/:id` routes: what the owner could allow a schedule of an agent not yet created. */
router.post('/mcp-consent/offer', checkSchedulesCreate, consentHost.handlers.draft);
router.get('/:id/mcp-consent', checkSchedulesAccess, consentHost.handlers.get);
router.post('/:id/mcp-consent', checkSchedulesCreate, consentHost.handlers.confirm);
router.delete('/:id/mcp-consent', checkSchedulesCreate, consentHost.handlers.revoke);
const scheduledOboHandler = (method) => (req, res, next) => {
  Promise.resolve(require('~/server/services/Schedules/obo')[method](req, res)).catch(next);
};
router.get('/:id/obo', checkSchedulesAccess, scheduledOboHandler('describeFromRequest'));
router.post('/:id/obo/:server', checkSchedulesCreate, scheduledOboHandler('enrollFromRequest'));
router.delete('/:id/obo/:server', checkSchedulesCreate, scheduledOboHandler('revokeFromRequest'));

router.get('/', checkSchedulesAccess, handlers.listSchedules);
router.get('/runs', checkSchedulesAccess, handlers.listRunHistory);
router.get(
  '/runs/:runId/pause',
  checkSchedulesAccess,
  createFixedPauseHandler({
    getKey: () => process.env.CREDS_KEY,
    canAccess: canAccessFixedPause,
    registry: methods,
    jobs: GenerationJobManager,
  }),
);
router.get(
  '/runs/:runId/stream',
  checkSchedulesAccess,
  protectChatReplayTelemetry,
  createFixedStreamHandler({
    getKey: () => process.env.CREDS_KEY,
    registry: methods,
    jobs: GenerationJobManager,
    canAccess: canAccessFixedPause,
    reattach: { find: methods.findFixedScheduleOccurrence, canAccess: canAccessFixedPause },
    loadKeepalive: require('~/server/middleware').loadStreamKeepaliveMs,
    getProtocol: require('~/server/controllers/agents/protocol')
      .negotiateExistingGenerationProtocol,
  }),
);
const fixedStop = createFixedStopHandlers({
  getKey: () => process.env.CREDS_KEY,
  canAccess: canAccessFixedPause,
  registry: methods,
  jobs: GenerationJobManager,
  stop: require('~/server/services/Agents/stop'),
});
router.get('/runs/:runId/stop', checkSchedulesAccess, fixedStop.issue);
router.post('/runs/:runId/stop', checkSchedulesAccess, fixedStop.stop);
router.get('/:id', checkSchedulesAccess, handlers.getSchedule);
router.post('/', checkSchedulesCreate, handlers.createSchedule);
router.patch('/:id', checkSchedulesCreate, handlers.updateSchedule);
router.delete('/:id', checkSchedulesCreate, handlers.deleteSchedule);
// Run-now mutates runtime state; gate it on CREATE like the UI does (not USE).
// This is also where LIMIT_MESSAGE_IP has to apply to a manual run: the fire itself is a
// loopback POST carrying the server's address, so limiting by IP there would pool every
// user into one bucket. Here the initiating client's address is still on the request.
// The USER limiter is NOT duplicated here; the fire token carries the authenticated id,
// so the chat router applies it to the loopback exactly once.
router.post(
  '/:id/run',
  ...(isEnabled(process.env.LIMIT_MESSAGE_IP) ? [messageIpLimiter] : []),
  checkSchedulesCreate,
  handlers.runScheduleNow,
);

module.exports = router;
